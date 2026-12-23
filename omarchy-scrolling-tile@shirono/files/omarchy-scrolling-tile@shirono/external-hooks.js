/* external-hooks.js */
// File IPC server for the scrolling-strip engine.
//
// Same protocol as hyprmon's: ~/.config/<uuid>/hooks/command.json is consumed
// once per poll (100 ms), status.json is rewritten on dirty or every 1 s.
// Four additions over the original:
//   - the new strip actions (focus-neighbor, swap-neighbor, resize-step,
//     open-terminal, toggle-float, defloat-all, toggle-fullscreen, reset-layout);
//   - the edge-click gate for the hyprmon-edge C helper: hooks/edge-state
//     (enabled/gap, rewritten with the status) plus the focus-edge action;
//   - a stale guard applied to EVERY file-IPC command: external writers may
//     include `ts` (epoch ms), and a command older than STALE_MS is dropped —
//     a key pressed while the engine was reloading must not fire on the next
//     load. In-process hotkey dispatch (hotkeys.js) omits ts and is never
//     stale.
//   - v0.744: hooks/x-clicks — the hyprmon-edge XI2 click relay (NDJSON,
//     consumed incrementally per poll). Raw button events from the X server
//     are the engine's only complete view of real clicks (see engine.js
//     #onClickActivate); they drive click-activation via ctx.onXClick.
//   - v0.764 (Phase 2): hooks/tile-order.json — the content-gated strip-order
//     mirror the strip-window-list applet watches, plus the activate-window
//     action (restore-if-parked + focus + pan-in by strip key).

const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Mainloop = imports.mainloop;

const STALE_MS = 10000;

class ExternalHooks {
    #uuid;
    #ctx;

    #pollId = 0;
    #statusDirty = true;
    #lastStatusWriteAt = 0;

    #baseDir;
    #statusPath;
    #commandPath;
    #edgeStatePath;
    #tileOrderPath;          // v0.764: content-gated strip-order mirror (applet)
    #tileOrderDirty = false;
    #lastTileOrderMonitors = '';
    #xClicksPath;        // v0.744: NDJSON click relay from hyprmon-edge (XI2)
    #xClicksConsumed = 0; // bytes of x-clicks already processed
    #lastBadCommandText = '';
    #lastBadCommandAt = 0;

    constructor(uuid, ctx) {
        this.#uuid = String(uuid || '');
        this.#ctx = ctx || Object.create(null);

        const cfg = GLib.get_user_config_dir();
        this.#baseDir = `${cfg}/${this.#uuid}/hooks`;
        this.#statusPath = `${this.#baseDir}/status.json`;
        this.#commandPath = `${this.#baseDir}/command.json`;
        this.#edgeStatePath = `${this.#baseDir}/edge-state`;
        this.#tileOrderPath = `${this.#baseDir}/tile-order.json`;
        this.#xClicksPath = `${this.#baseDir}/x-clicks`;

        this.#ensureDir();
        this.requestStatusRefresh('init');

        this.#pollId = Mainloop.timeout_add(100, () => {
            this.#pollOnce();
            return true;
        });
    }

    destroy() {
        if (this.#pollId) {
            try { Mainloop.source_remove(this.#pollId); } catch (e) {}
            this.#pollId = 0;
        }
        try { this.#writeStatusNow(); } catch (e) {}
        try { this.#writeTileOrderNow(); } catch (e) {}
    }

    getPaths() {
        return {
            baseDir: this.#baseDir,
            statusPath: this.#statusPath,
            commandPath: this.#commandPath,
            tileOrderPath: this.#tileOrderPath,
        };
    }

    requestStatusRefresh(reason = '') {
        this.#statusDirty = true;
        // v0.764: a retile commit is the tile-order mirror's update point.
        // The content gate inside #writeTileOrderNow keeps an unchanged
        // strip order from rewriting the file (no wake-ups for the applet).
        if (reason === 'retile') this.#tileOrderDirty = true;
    }

    #ensureDir() {
        try {
            const dir = Gio.File.new_for_path(this.#baseDir);
            if (!dir.query_exists(null)) dir.make_directory_with_parents(null);
        } catch (e) {
            global.logError(`omarchy-scrolling-tile: external-hooks ensureDir failed: ${e}`);
        }
    }

    #pollOnce() {
        this.#ensureDir();
        this.#consumeCommandFile();
        this.#consumeXClicksFile();

        const now = Date.now();
        if (this.#statusDirty || (now - this.#lastStatusWriteAt) >= 1000) {
            this.#writeStatusNow();
        }
        this.#writeTileOrderNow();
    }

    #writeStatusNow() {
        const snapshot = (this.#ctx.getStatusSnapshot && this.#ctx.getStatusSnapshot()) || null;
        if (!snapshot) return;

        const data = JSON.stringify(snapshot, null, 2);
        try {
            const file = Gio.File.new_for_path(this.#statusPath);
            file.replace_contents(data, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
            this.#statusDirty = false;
            this.#lastStatusWriteAt = Date.now();
        } catch (e) {
            global.logError(`omarchy-scrolling-tile: external-hooks write status failed: ${e}`);
        }

        // Edge-click gate + gap width for the hyprmon-edge helper: strips stay
        // mapped only while tiling is enabled, and their width tracks the gap.
        try {
            const active = snapshot.active || null;
            const enabled = !!(active && active.tilingEnabled);
            const gap = Math.max(0, Math.floor(Number(snapshot.outerGapPx) || 0));
            const ef = Gio.File.new_for_path(this.#edgeStatePath);
            ef.replace_contents(`enabled=${enabled ? 1 : 0}\ngap=${gap}\n`,
                null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        } catch (e) {}
    }

    // v0.764 (Phase 2): the content-gated tile-order mirror the strip-window-list
    // applet watches. The engine marks it dirty on every retile commit
    // (requestStatusRefresh('retile')); we rewrite the file ONLY when the strip
    // CONTENT actually changed, so the applet's FileMonitor is never woken for an
    // identical order. `ts` rides along for consumers but never participates in
    // the gate. Schema: { ts, workspace, monitors:[{ monitor, windows:
    // [{ key, xid, title, wmClass, parked }] }] } — windows in strip order.
    #writeTileOrderNow() {
        if (!this.#tileOrderDirty) return;
        if (typeof this.#ctx.getTileOrderSnapshot !== 'function') {
            this.#tileOrderDirty = false;
            return;
        }
        let snap = null;
        try { snap = this.#ctx.getTileOrderSnapshot(); } catch (e) { snap = null; }
        this.#tileOrderDirty = false;
        if (!snap || !Array.isArray(snap.monitors)) return;

        // Content gate: compare the monitors payload (without ts) so an unchanged
        // strip order is a no-op. The gate only advances AFTER a successful
        // write — a transient IO failure retries on the next retile.
        const monitors = snap.monitors;
        const payload = JSON.stringify(monitors);
        if (payload === this.#lastTileOrderMonitors) return;

        const data = JSON.stringify(Object.assign({ ts: Date.now() }, snap), null, 2);
        try {
            const file = Gio.File.new_for_path(this.#tileOrderPath);
            file.replace_contents(data, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
            this.#lastTileOrderMonitors = payload;
        } catch (e) {
            global.logError(`omarchy-scrolling-tile: external-hooks write tile-order failed: ${e}`);
        }
    }

    #consumeCommandFile() {
        let text = null;
        let file = null;
        try {
            file = Gio.File.new_for_path(this.#commandPath);
            if (!file.query_exists(null)) return;

            const [ok, contents] = file.load_contents(null);
            if (!ok) return;
            text = String(contents || '').trim();
        } catch (e) {
            global.logError(`omarchy-scrolling-tile: external-hooks read command failed: ${e}`);
            return;
        }

        if (!text) return;

        let payload = null;
        try {
            payload = JSON.parse(text);
        } catch (e) {
            const now = Date.now();
            if (text !== this.#lastBadCommandText || (now - this.#lastBadCommandAt) > 2000) {
                global.logError(`omarchy-scrolling-tile: external-hooks invalid command json: ${e}`);
                this.#lastBadCommandText = text;
                this.#lastBadCommandAt = now;
            }
            return;
        }

        this.#lastBadCommandText = '';
        this.#lastBadCommandAt = 0;

        // consume once (after successful parse)
        try {
            if (file && file.query_exists(null)) file.delete(null);
        } catch (e) {
            global.logError(`omarchy-scrolling-tile: external-hooks delete command failed: ${e}`);
            return;
        }

        const list = Array.isArray(payload) ? payload : [payload];
        for (const cmd of list) this.execute(cmd);
        this.requestStatusRefresh('command-applied');
    }

    // v0.744: consume the hyprmon-edge XI2 click relay (hooks/x-clicks).
    // NDJSON: one line per raw button event, appended by the C helper
    // ({x, y, button, press, time, ts}). We track a consumed byte offset;
    // when the file SHRINKS the helper rotated it — restart at 0 (the drop
    // is at most a few stale clicks). Only lines ending in \n are processed;
    // a partial tail stays unconsumed until complete. ts gets the same
    // stale guard as commands: a click recorded before an engine reload must
    // not fire on the next load.
    #consumeXClicksFile() {
        if (!this.#ctx.onXClick) return;
        let text;
        try {
            const file = Gio.File.new_for_path(this.#xClicksPath);
            if (!file.query_exists(null)) { this.#xClicksConsumed = 0; return; }
            const [ok, contents] = file.load_contents(null);
            if (!ok) return;
            text = String(contents || ''); // ASCII NDJSON: bytes == chars
        } catch (e) {
            return;
        }
        if (text.length < this.#xClicksConsumed) this.#xClicksConsumed = 0; // rotated
        const fresh = text.slice(this.#xClicksConsumed);
        const nl = fresh.lastIndexOf('\n');
        if (nl < 0) return; // no complete line yet
        this.#xClicksConsumed += nl + 1;

        const lines = fresh.slice(0, nl).split('\n');
        if (lines.length > 200) lines.splice(0, lines.length - 200); // flood cap: newest win
        for (const line of lines) {
            const t = line.trim();
            if (!t) continue;
            let ev;
            try { ev = JSON.parse(t); } catch (e2) { continue; } // torn line: drop
            if (!ev || typeof ev !== 'object') continue;
            const x = Number(ev.x), y = Number(ev.y), button = Number(ev.button);
            if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(button)) continue;
            if (this.#isStale({ ts: Number(ev.ts) })) continue;
            try {
                this.#ctx.onXClick(x, y, button, !!ev.press, Number.isFinite(Number(ev.time)) ? Number(ev.time) : null);
            } catch (e3) {
                global.logError(`omarchy-scrolling-tile: external-hooks x-click failed: ${e3}`);
            }
        }
    }

    #parseWorkspaceIndex(cmd) {
        if (!cmd || typeof cmd !== 'object') return this.#ctx.getActiveWorkspaceIndex ? this.#ctx.getActiveWorkspaceIndex() : 0;

        // Same Number(null) === 0 trap as the monitor parse: null/absent
        // fields must fall through to the active workspace, not become ws 0.
        if (cmd.ws !== null && cmd.ws !== undefined) {
            const rawWsIndex2 = Number(cmd.ws);
            if (Number.isFinite(rawWsIndex2) && rawWsIndex2 >= 0) return Math.floor(rawWsIndex2);
        }

        if (cmd.wsIndex !== null && cmd.wsIndex !== undefined) {
            const rawIdx = Number(cmd.wsIndex);
            if (Number.isFinite(rawIdx) && rawIdx >= 0) return Math.floor(rawIdx);
        }

        const rawWs = Number(cmd.workspace);
        if (Number.isFinite(rawWs) && rawWs > 0) return Math.floor(rawWs - 1);

        return this.#ctx.getActiveWorkspaceIndex ? this.#ctx.getActiveWorkspaceIndex() : 0;
    }

    #isStale(cmd) {
        const ts = Number(cmd.ts);
        return Number.isFinite(ts) && (Date.now() - ts) > STALE_MS;
    }

    // Public dispatch entry: the engine routes in-process hotkey presses
    // through here too, so hotkeys and file-IPC commands share one action
    // table. `ts` is optional — omitted (in-process dispatch) means never
    // stale; file-IPC writers include it for the reload stale guard.
    execute(cmd) {
        if (typeof cmd === 'string') cmd = { action: cmd };
        if (!cmd || typeof cmd !== 'object') return;

        const action = String(cmd.action || '').trim().toLowerCase();
        if (!action) return;

        // Stale guard for every action (press during a reload must not fire later).
        if (this.#isStale(cmd)) {
            if (this.#ctx.logCmd) this.#ctx.logCmd(`cmd-stale action=${action}`);
            return;
        }
        if (this.#ctx.logCmd) {
            const extra = [];
            if (cmd.workspace !== undefined && cmd.workspace !== null) extra.push(`ws=${cmd.workspace}`);
            if (cmd.monitor !== undefined && cmd.monitor !== null) extra.push(`mon=${cmd.monitor}`);
            if (cmd.dir) extra.push(`dir=${cmd.dir}`);
            if (cmd.key) extra.push(`key=${cmd.key}`);
            this.#ctx.logCmd(`cmd action=${action}${extra.length ? ' ' + extra.join(' ') : ''}`);
        }

        const wsIndex = this.#parseWorkspaceIndex(cmd);
        // Keep an absent/explicit-null monitor as null (engine resolves the
        // focused window's monitor); Number(null) === 0 must not become a
        // real monitor index here.
        const monitor = (cmd.monitor === null || cmd.monitor === undefined || !Number.isFinite(Number(cmd.monitor)))
            ? null
            : Math.floor(Number(cmd.monitor));
        const dir = String(cmd.dir || '').trim().toLowerCase();

        try {
            if (action === 'toggle-tiling' || action === 'toggle-autotiling' || action === 'toggle-autotile') {
                if (this.#ctx.toggleTilingForWorkspace) this.#ctx.toggleTilingForWorkspace(wsIndex);
                return;
            }
            if (action === 'toggle-gaps' || action === 'toggle-workspace-gaps') {
                if (this.#ctx.toggleGapsForWorkspace) this.#ctx.toggleGapsForWorkspace(wsIndex);
                return;
            }
            if (action === 'toggle-scrolling' || action === 'toggle-scroll') {
                if (this.#ctx.toggleScrollingForWorkspace) this.#ctx.toggleScrollingForWorkspace(wsIndex, monitor);
                return;
            }
            if (action === 'focus-neighbor') {
                if (this.#ctx.focusNeighbor) this.#ctx.focusNeighbor(wsIndex, monitor, dir || 'next');
                return;
            }
            if (action === 'focus-neighbor-pointer') {
                if (this.#ctx.focusNeighborPointer) this.#ctx.focusNeighborPointer(wsIndex, monitor, dir || 'next');
                return;
            }
            if (action === 'activate-window' || action === 'activate-strip-window') {
                // v0.764 (Phase 2): the strip-window-list applet activates a window
                // by its strip key (from tile-order.json). The engine restores it
                // if parked, focuses it, and pans the strip in. `key` is required.
                const key = (cmd.key === null || cmd.key === undefined) ? '' : String(cmd.key);
                if (!key) return;
                if (this.#ctx.activateWindow) this.#ctx.activateWindow(wsIndex, monitor, key);
                return;
            }
            if (action === 'focus-edge') {
                // hyprmon-edge C helper: click on a monitor's edge strip.
                // dir is W/E, monitorX is the clicked monitor's x origin.
                // xt (v0.744) is the X server time of the strip press — the
                // engine uses it to collapse this command against the XI2
                // click relay's copy of the same physical click.
                if (this.#ctx.focusEdgeMonitor) this.#ctx.focusEdgeMonitor(cmd.monitorX, dir, monitor, cmd.xt);
                return;
            }
            if (action === 'swap-neighbor') {
                if (this.#ctx.swapNeighbor) this.#ctx.swapNeighbor(wsIndex, monitor, dir || 'next');
                return;
            }
            if (action === 'resize-step') {
                let sign = Number(cmd.sign);
                if (!Number.isFinite(sign)) {
                    const arg = String(cmd.arg || '').trim().toLowerCase();
                    sign = (arg === 'shrink' || arg === 'minus' || arg === '-1') ? -1 : 1;
                }
                if (this.#ctx.resizeStep) this.#ctx.resizeStep(wsIndex, monitor, sign > 0 ? 1 : -1);
                return;
            }
            if (action === 'open-terminal') {
                if (this.#ctx.openTerminal) this.#ctx.openTerminal();
                return;
            }
            if (action === 'reveal-edge') {
                if (this.#ctx.revealEdgeOnFocusedMonitor) this.#ctx.revealEdgeOnFocusedMonitor(wsIndex, monitor);
                return;
            }
            if (action === 'retile' || action === 'force-retile') {
                const force = String(cmd.arg || '').toLowerCase() === 'force';
                if (this.#ctx.retileWorkspace) this.#ctx.retileWorkspace(wsIndex, force);
                return;
            }
            if (action === 'reset-layout') {
                if (this.#ctx.resetLayout) this.#ctx.resetLayout(wsIndex);
                return;
            }
            if (action === 'toggle-float') {
                if (this.#ctx.toggleFloatFocused) this.#ctx.toggleFloatFocused();
                return;
            }
            if (action === 'defloat-all') {
                if (this.#ctx.defloatAllWindows) this.#ctx.defloatAllWindows();
                return;
            }
            if (action === 'toggle-fullscreen') {
                // v0.773: Muffin fullscreen toggle on the focused window; the
                // engine re-flows the strip around it (and back into its slot).
                if (this.#ctx.toggleFullscreenFocused) this.#ctx.toggleFullscreenFocused();
                return;
            }
            if (action === 'dump-geometry' || action === 'geom-dump') {
                if (this.#ctx.dumpGeometry) this.#ctx.dumpGeometry();
                return;
            }
            if (action === 'dump-stats' || action === 'stats') {
                if (this.#ctx.dumpStats) this.#ctx.dumpStats();
                return;
            }
            if (action === 'dump-ghosts' || action === 'ghost-dump') {
                if (this.#ctx.dumpGhosts) this.#ctx.dumpGhosts();
                return;
            }
            if (action === 'perf-reset' || action === 'stats-reset') {
                if (this.#ctx.perfReset) this.#ctx.perfReset();
                return;
            }
            if (action === 'perf-ab' || action === 'ab') {
                const mode = String(cmd.mode || cmd.arg || '').trim().toLowerCase();
                const legacy = (mode === 'legacy' || mode === 'off' || mode === 'true' || mode === '1');
                if (this.#ctx.perfAB) this.#ctx.perfAB(legacy);
                return;
            }
            if (action === 'show-status') {
                if (this.#ctx.showActiveStatusHud) this.#ctx.showActiveStatusHud();
                return;
            }
            if (action === 'notify') {
                if (this.#ctx.notify) this.#ctx.notify(String(cmd.message || ''));
                return;
            }

            global.log(`omarchy-scrolling-tile: external-hooks unknown action: ${action}`);
        } catch (e) {
            global.logError(`omarchy-scrolling-tile: external-hooks execute action '${action}' failed: ${e}`);
        }
    }
}

module.exports = { ExternalHooks };
/* external-hooks.js END */