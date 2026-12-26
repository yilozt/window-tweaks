// Built-in Steam game rule for SSD windows.
//
// The feature owns the /proc/<pid>/maps probes and the per-window game state,
// so the tracker only resolves the effective built-in rule through the
// `steamGames` service. The setting can disable the rule at runtime; changing
// it clears or re-probes the watched windows and notifies the tracker to
// reapply their titlebar settings.

import {debugLog} from '../../infra/log.js';
import {Feature} from '../feature.js';
import {STEAM_GAME_RULE} from './detect.js';
import {probeSteamGame} from './probe.js';

export class SteamGamesFeature extends Feature {
    static id = 'steamGames';
    static provides = ['steamGames'];

    /**
     * @param {(pid: number) => Promise<boolean>} [probe] process-map probe;
     *   injectable for tests.
     */
    constructor(probe = probeSteamGame) {
        super();
        this._probe = probe;
        this._enabled = true;
        this._games = new Set();
        this._probes = new Map();
        this._service = {
            ruleFor: win => this._enabled && this._games.has(win)
                ? STEAM_GAME_RULE
                : null,
        };
    }

    enable(ctx = this.ctx) {
        super.enable(ctx);
        this._games.clear();
        this._probes.clear();
        this._enabled = this._readEnabled();
        ctx.provide('steamGames', this._service);
        for (const win of ctx.watchedWindows())
            this._probeWindow(win);
    }

    disable() {
        const ctx = this.ctx;
        if (ctx?.hasService('steamGames'))
            ctx.revoke('steamGames', this._service);
        this._games.clear();
        this._probes.clear();
        super.disable();
    }

    onWindowAdded(win, _frame) {
        this._probeWindow(win);
    }

    onWindowRemoved(win, _frame) {
        this._probes.delete(win);
        this._games.delete(win);
    }

    onSettingsChanged(config) {
        const enabled = this._readEnabled(config);
        if (enabled === this._enabled)
            return;
        this._enabled = enabled;
        this._probes.clear();
        if (!enabled) {
            const changed = [...this._games];
            this._games.clear();
            for (const win of changed)
                this.ctx?.windowRuleChanged(win);
            return;
        }
        for (const win of this.ctx?.watchedWindows() ?? [])
            this._probeWindow(win);
    }

    _readEnabled(config = this.ctx?.config) {
        if (config && typeof config.steamGames === 'boolean')
            return config.steamGames;
        return this.ctx?.settings?.get_boolean('steam-games') ?? true;
    }

    _probeWindow(win) {
        const ctx = this.ctx;
        if (!this.enabled || !this._enabled || !win ||
            !ctx?.isWatched(win))
            return;
        const pid = ctx.clientPidForWindow(win);
        if (pid <= 0 || this._probes.get(win) === pid)
            return;
        this._probes.set(win, pid);
        Promise.resolve(this._probe(pid)).then(isGame => {
            if (!this.enabled || !this._enabled ||
                !ctx.isWatched(win) || this._probes.get(win) !== pid)
                return;
            const wasGame = this._games.has(win);
            if (isGame)
                this._games.add(win);
            else
                this._games.delete(win);
            if (wasGame === isGame)
                return;
            if (isGame)
                debugLog(`[window-tweaks] builtin rule ${win.get_id()} ` +
                    'steam-game');
            ctx.windowRuleChanged(win);
        }, () => {
            // a probing error keeps the window on the normal rules
        });
    }
}
