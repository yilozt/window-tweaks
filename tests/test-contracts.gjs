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
    proxyTagEntryMatchPid,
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

// Mixed Wayland-proxy and X11-helper tag entries match by their own identity.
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
    const clientFrame = parseProxyTagFrame(JSON.stringify({
        version: 1,
        proxy_pid: 610,
        full: true,
        entries: [{
            client: 3,
            win: 8,
            pid: 910,
            app_id: 'org.example.App',
            title: 'Shared',
            geometry: [0, 0, 320, 220],
            tag: 'ssd-frame:csd',
        }],
    }), {matchBy: 'client'});
    check('matchPid' in proxyFrame.entries[0], false,
        'default proxy frame keeps the legacy entry shape');
    check(proxyFrame.entries[0].proxyPid, 600,
        'default proxy entry keeps its proxy pid');
    check(clientFrame.entries[0].proxyPid, 610,
        'client entry keeps the helper proxy pid');
    check(clientFrame.entries[0].matchPid, 910,
        'client entry carries its X11 client match pid');

    const matched = matchProxyTags(
        [...proxyFrame.entries, ...clientFrame.entries],
        [
            {key: 'wayland', order: 1, pid: 600,
                appIds: ['org.example.app'], title: 'Shared',
                width: 320, height: 220},
            {key: 'x11', order: 2, pid: 910,
                appIds: ['org.example.app'], title: 'Shared',
                width: 320, height: 220},
        ]);
    check(matched.get('wayland'), 'ssd-frame:ssd',
        'Wayland proxy entry matches the proxy pid');
    check(matched.get('x11'), 'ssd-frame:csd',
        'X11 helper entry matches the client pid');
    check(matched.size, 2, 'mixed entries match their own windows');

    const sameRaw = {
        version: 1,
        proxy_pid: 777,
        full: true,
        entries: [{
            client: 1,
            win: 2,
            pid: 700,
            app_id: '',
            title: '',
            geometry: null,
            tag: 'ssd-frame:ssd',
        }],
    };
    const cache = new ProxyTagCache();
    const clientSame = parseProxyTagFrame(JSON.stringify(sameRaw),
        {matchBy: 'client'});
    check(cache.applyFrame(clientSame), true,
        'cache accepts a client-matched entry');
    check(cache.applyFrame(parseProxyTagFrame(JSON.stringify(sameRaw))), true,
        'cache detects a match identity change');
    check('matchPid' in cache.entriesFor(777)[0], false,
        'proxy-matched cache entry drops matchPid');

    const multi = new ProxyTagCache();
    check(multi.applyFrame(proxyFrame), true,
        'multi cache adds proxy channel');
    check(multi.applyFrame(clientFrame), true,
        'multi cache adds X11 channel');
    check(multi.entriesFor(600).length, 1, 'proxy channel entries kept');
    check(multi.entriesFor(610).length, 1, 'X11 channel entries kept');
    check(multi.snapshot().length, 2, 'snapshot aggregates both channels');
    check(multi.removeProxy(610), true, 'X11 channel disconnect removes proxy');
    check(multi.entriesFor(600).length, 1,
        'proxy channel survives the X11 disconnect');
    check(multi.entriesFor(610).length, 0, 'closed X11 entries are gone');
}

// Owner entry diffing only reports changed records and their match PIDs.
{
    const entry = (proxyPid, client, win, pid, tag, matchBy = null) => {
        const frame = parseProxyTagFrame(JSON.stringify({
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
        }), matchBy ? {matchBy} : {});
        return frame.entries[0];
    };
    const wayland = entry(600, 2, 7, 900, 'ssd-frame:ssd');
    const waylandSame = entry(600, 2, 7, 900, 'ssd-frame:ssd');
    const waylandChanged = entry(600, 2, 7, 900, 'ssd-frame:none');
    const x11 = entry(610, 3, 8, 910, 'ssd-frame:ssd', 'client');
    const x11Other = entry(610, 3, 9, 911, 'ssd-frame:ssd', 'client');
    const x11PidChanged = entry(610, 3, 8, 912, 'ssd-frame:ssd', 'client');

    check(proxyTagEntryMatchPid(wayland), 600,
        'Wayland entry matches by proxy pid');
    check(proxyTagEntryMatchPid(x11), 910,
        'X11 entry matches by client pid');
    check(sameProxyTagEntry(wayland, waylandSame), true,
        'identical entries compare equal');
    check(sameProxyTagEntry(wayland, {...wayland, matchPid: 900}), false,
        'match pid participates in entry equality');

    const unchanged = diffProxyTagEntries([wayland, x11],
        [waylandSame, x11]);
    check(unchanged.affectedPids.length, 0,
        'unchanged entries affect no match pid');
    check(unchanged.changed.length, 0, 'unchanged entries have no diff');
    check(unchanged.added.length + unchanged.removed.length, 0,
        'unchanged entries are neither added nor removed');

    const mixed = diffProxyTagEntries([wayland, x11],
        [waylandChanged, x11]);
    check(mixed.affectedPids.length, 1,
        'mixed update affects one owner pid');
    check(mixed.affectedPids[0], 600,
        'mixed update affects only the changed Wayland pid');
    check(mixed.changed.length, 1, 'mixed update reports one changed entry');
    check(mixed.changed[0].previous, wayland,
        'diff records the previous entry');
    check(mixed.changed[0].next, waylandChanged,
        'diff records the next entry');

    const changedX11 = diffProxyTagEntries([x11, x11Other],
        [entry(610, 3, 8, 910, 'ssd-frame:csd', 'client'), x11Other]);
    check(changedX11.affectedPids.length, 1,
        'X11 update affects one client pid');
    check(changedX11.affectedPids[0], 910,
        'X11 update does not rematch unchanged client windows');

    const pidChange = diffProxyTagEntries([x11], [x11PidChanged]);
    check(pidChange.affectedPids.length, 2,
        'client pid change affects old and new match pids');
    check(pidChange.affectedPids.includes(910), true,
        'client pid change includes the old pid');
    check(pidChange.affectedPids.includes(912), true,
        'client pid change includes the new pid');

    const removed = diffProxyTagEntries([x11, x11Other], [x11Other]);
    check(removed.removed.length, 1, 'removed entry reported');
    check(removed.removed[0], x11, 'removed entry identity kept');
    check(removed.affectedPids.length, 1, 'removed entry affects its pid');
    check(removed.affectedPids[0], 910, 'removed entry affects its client');

    const added = diffProxyTagEntries([x11Other], [x11, x11Other]);
    check(added.added.length, 1, 'added entry reported');
    check(added.added[0], x11, 'added entry identity kept');
    check(added.affectedPids.length, 1, 'added entry affects its pid');
    check(added.affectedPids[0], 910, 'added entry affects its client');

    const cleared = diffProxyTagEntries([x11], []);
    check(cleared.removed.length, 1, 'clearing an owner removes its entries');
    check(cleared.affectedPids[0], 910, 'clear affects the removed entry pid');
    check(diffProxyTagEntries([], []).affectedPids.length, 0,
        'empty owner diff is empty');
}

// Client-matched fallback keeps rename/reclass tags and rejects ambiguity.
{
    const makeEntry = (title, appId, tag = 'ssd-frame:ssd', win = 11) =>
        parseProxyTagFrame(JSON.stringify({
            version: 1,
            proxy_pid: 700,
            full: true,
            entries: [{
                client: 4,
                win,
                pid: 900,
                app_id: appId,
                title,
                geometry: [0, 0, 320, 220],
                tag,
            }],
        }), {matchBy: 'client'}).entries[0];
    const oldEntry = makeEntry('Old Title', 'org.example.App');
    const newEntry = makeEntry('New Title', 'org.example.App');
    const oldWin = {key: 'win', order: 1, pid: 900,
        appIds: ['org.example.app'], title: 'Old Title',
        width: 320, height: 220};
    const newWin = {...oldWin, title: 'New Title'};

    check(matchProxyTags([oldEntry], [newWin]).get('win'),
        'ssd-frame:ssd',
        'Shell-first title refresh keeps the tag via fallback');
    check(matchProxyTags([newEntry], [oldWin]).get('win'),
        'ssd-frame:ssd',
        'helper-first title update keeps the tag via fallback');
    check(matchProxyTags([oldEntry], [oldWin]).get('win'),
        'ssd-frame:ssd', 'exact title match still works');

    const oldClass = makeEntry('Same Title', 'org.example.Old');
    const newClass = makeEntry('Same Title', 'org.example.New');
    const oldClassWin = {...oldWin, title: 'Same Title',
        appIds: ['org.example.old']};
    const newClassWin = {...oldClassWin, appIds: ['org.example.new']};
    check(matchProxyTags([oldClass], [newClassWin]).get('win'),
        'ssd-frame:ssd', 'Shell-first class refresh keeps the tag');
    check(matchProxyTags([newClass], [oldClassWin]).get('win'),
        'ssd-frame:ssd', 'helper-first class update keeps the tag');

    const entryA = makeEntry('A1', 'org.example.App');
    const entryB2 = makeEntry('B1', 'org.example.App',
        'ssd-frame:csd', 12);
    const winA = {key: 'A', order: 1, pid: 900,
        appIds: ['org.example.app'], title: 'A2',
        width: 320, height: 220};
    const winB = {key: 'B', order: 2, pid: 900,
        appIds: ['org.example.app'], title: 'B1',
        width: 320, height: 220};
    const multi = matchProxyTags([entryA, entryB2], [winA, winB]);
    check(multi.get('A'), 'ssd-frame:ssd',
        'same-pid rename keeps the renamed window tag');
    check(multi.get('B'), 'ssd-frame:csd',
        'same-pid rename keeps the sibling exact tag');

    const ambiguous = matchProxyTags([entryA, entryB2], [
        {...winA, key: 'A', title: 'Other A'},
        {...winB, key: 'B', title: 'Other B'},
    ]);
    check(ambiguous.size, 0,
        'ambiguous same-pid fallback does not mis-tag siblings');

    const siblingWin = {key: 'sibling', order: 3, pid: 900,
        appIds: ['org.example.app'], title: 'Sibling',
        width: 320, height: 220};
    const otherAppSibling = {...siblingWin,
        appIds: ['org.example.Other']};
    const uniqueFallback = matchProxyTags([entryA],
        [winA, otherAppSibling]);
    check(uniqueFallback.get('A'), 'ssd-frame:ssd',
        'fallback tags the unique same-pid window');
    check(uniqueFallback.has('sibling'), false,
        'fallback does not tag a CSD sibling with another app');
    check(matchProxyTags([entryA], [otherAppSibling]).size, 0,
        'geometry-only sibling match is rejected');
    check(matchProxyTags([entryA], [winA, siblingWin]).size, 0,
        'same-app sibling ambiguity skips fallback tagging');
    check(matchProxyTags([], [newWin]).size, 0,
        'entry release clears the tag immediately');
}

// Deterministic entry ordering keeps tie-breaks stable across updates.
{
    const makeEntries = (title, width) => {
        const frame = parseProxyTagFrame(JSON.stringify({
            version: 1,
            proxy_pid: 700,
            full: true,
            entries: [
                {client: 1, win: 1, pid: 900, app_id: 'app',
                    title, geometry: [0, 0, width, 200],
                    tag: 'ssd-frame:ssd'},
                {client: 1, win: 2, pid: 900, app_id: 'app',
                    title, geometry: [0, 0, width, 200],
                    tag: 'ssd-frame:csd'},
            ],
        }), {matchBy: 'client'});
        return frame.entries;
    };
    const windows = (title, width) => [
        {key: 'w1', order: 1, pid: 900, appIds: ['app'],
            title, width, height: 200},
        {key: 'w2', order: 2, pid: 900, appIds: ['app'],
            title, width, height: 200},
    ];
    const first = makeEntries('Same', 320);
    const initial = matchProxyTags(first, windows('Same', 320));
    check(initial.get('w1'), 'ssd-frame:ssd',
        'initial tie assigns the first sorted entry to the first window');
    check(initial.get('w2'), 'ssd-frame:csd',
        'initial tie assigns the second sorted entry to the second window');

    const updated = makeEntries('Renamed', 400);
    const reversed = [updated[1], updated[0]];
    const after = matchProxyTags(reversed, windows('Renamed', 400));
    check(after.get('w1'), 'ssd-frame:ssd',
        'repeated title/geometry update keeps the first window tag');
    check(after.get('w2'), 'ssd-frame:csd',
        'repeated title/geometry update keeps the second window tag');
}

// Pure owner index handles incremental frames, full replacement and disconnects.
{
    const make = (proxyPid, client, win, pid, tag, matchBy = null,
        title = 'Example') => parseProxyTagFrame(JSON.stringify({
        version: 1,
        proxy_pid: proxyPid,
        full: true,
        entries: [{
            client,
            win,
            pid,
            app_id: 'org.example.App',
            title,
            geometry: [0, 0, 320, 220],
            tag,
        }],
    }), matchBy ? {matchBy} : {}).entries[0];

    const wayland = make(600, 1, 1, 500, 'ssd-frame:ssd');
    const x11a = make(610, 2, 20, 900, 'ssd-frame:ssd', 'client');
    const x11b = make(610, 2, 30, 910, 'ssd-frame:ssd', 'client');
    const index = new ProxyTagIndex();
    index.load([wayland, x11a, x11b]);
    check(index.entriesForMatchPid(600).length, 1,
        'index loads the Wayland proxy pid');
    check(index.entriesForMatchPid(900)[0].tag, 'ssd-frame:ssd',
        'index loads the first X11 client pid');
    check(index.entriesForMatchPid(910)[0].tag, 'ssd-frame:ssd',
        'index loads the second X11 client pid');

    const updatedA = make(610, 2, 20, 900, 'ssd-frame:csd', 'client',
        'Renamed');
    const affected = index.applyDelta(610, [updatedA], []);
    check(affected.length, 1,
        'incremental update affects only one match pid');
    check(affected[0], 900, 'incremental update affects the changed client');
    check(index.entriesForMatchPid(900)[0].tag, 'ssd-frame:csd',
        'incremental update replaces the changed entry');
    check(index.entriesForMatchPid(900)[0].title, 'Renamed',
        'incremental update replaces changed metadata');
    check(index.entriesForMatchPid(910)[0].title, 'Example',
        'incremental update leaves the other client untouched');
    check(index.entriesForMatchPid(600)[0].tag, 'ssd-frame:ssd',
        'incremental update leaves the other owner untouched');

    const removed = index.applyDelta(610, [], [{client: 2, win: 20}]);
    check(removed.length, 1, 'incremental removal affects one match pid');
    check(removed[0], 900, 'incremental removal affects the removed client');
    check(index.entriesForMatchPid(900).length, 0,
        'incremental removal drops the entry');
    check(index.entriesForMatchPid(910).length, 1,
        'incremental removal keeps the sibling');

    const pidMove = make(610, 2, 30, 912, 'ssd-frame:ssd', 'client');
    const moved = index.applyDelta(610, [pidMove], []);
    check(moved.includes(910) && moved.includes(912), true,
        'incremental pid change affects old and new client pids');
    check(index.entriesForMatchPid(910).length, 0,
        'incremental pid change clears the old bucket');
    check(index.entriesForMatchPid(912).length, 1,
        'incremental pid change fills the new bucket');

    const x11c = make(610, 2, 40, 920, 'ssd-frame:ssd', 'client');
    const replaced = index.replaceOwner(610, [x11c]);
    check(replaced.includes(912) && replaced.includes(920), true,
        'full frame replacement reports removed and added pids');
    check(index.entriesForMatchPid(912).length, 0,
        'full frame replacement drops old entries');
    check(index.entriesForMatchPid(920).length, 1,
        'full frame replacement installs new entries');
    check(index.entriesForMatchPid(600).length, 1,
        'full frame replacement leaves other owners untouched');

    const disconnected = index.removeOwner(610);
    check(disconnected.length, 1,
        'owner disconnect affects the owner match pid');
    check(disconnected[0], 920, 'owner disconnect reports the lost pid');
    check(index.entriesForMatchPid(920).length, 0,
        'owner disconnect drops the owner entries');
    check(index.entriesForMatchPid(600).length, 1,
        'owner disconnect keeps the other owner');

    const overlapInitial = parseProxyTagFrame(JSON.stringify({
        version: 1,
        proxy_pid: 610,
        full: true,
        entries: [{
            client: 2,
            win: 50,
            pid: 950,
            app_id: 'org.example.App',
            title: 'Old',
            geometry: [0, 0, 320, 220],
            tag: 'ssd-frame:ssd',
        }],
    }), {matchBy: 'client'});
    const overlapDelta = parseProxyTagFrame(JSON.stringify({
        version: 1,
        proxy_pid: 610,
        full: false,
        entries: [{
            client: 2,
            win: 50,
            pid: 950,
            app_id: 'org.example.App',
            title: 'New',
            geometry: [0, 0, 320, 220],
            tag: 'ssd-frame:ssd',
        }],
        removed: [[2, 50]],
    }), {matchBy: 'client'});
    const overlapCache = new ProxyTagCache();
    const overlapIndex = new ProxyTagIndex();
    overlapCache.applyFrame(overlapInitial);
    overlapIndex.load(overlapInitial.entries);
    check(overlapCache.applyFrame(overlapDelta), true,
        'cache accepts overlapping delta');
    const overlapAffected = overlapIndex.applyDelta(610,
        overlapDelta.entries, overlapDelta.removed);
    check(overlapAffected.includes(950), true,
        'overlap delta reports the affected pid');
    check(overlapCache.entriesFor(610).length, 0,
        'cache overlap final state is removed');
    check(overlapIndex.entriesForMatchPid(950).length, 0,
        'index overlap agrees with cache removal');

    const reverse = new ProxyTagIndex();
    const second = make(700, 1, 2, 930, 'ssd-frame:csd', 'client');
    const first = make(700, 1, 1, 930, 'ssd-frame:ssd', 'client');
    reverse.load([second, first]);
    const sorted = reverse.entriesForMatchPid(930);
    check(sorted[0].tag, 'ssd-frame:ssd',
        'index sorts entries deterministically by key');
    check(sorted[1].tag, 'ssd-frame:csd',
        'index keeps the second deterministic entry');
}

console.log(`contracts: ${checks} checks passed`);
