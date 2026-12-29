"use strict";
// appUsage.js - Local app usage history that ranks the apps you use among equal matches.
const GLib = imports.gi.GLib;
const Gio = imports.gi.Gio;
const Cinnamon = imports.gi.Cinnamon;
const Mainloop = imports.mainloop;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
// ── App usage ──────────────────────────────────────────────────────────
// A small local history so the apps you use rise among equally good matches
// ("fi" → the browser you use). Launches count 1 and switching to an app
// counts 0.25 at most every ten minutes; scores halve every two weeks. It is
// kept only in ~/.cache, is never read by anything else, and is deleted when
// the setting is turned off.
const USAGE_HALF_LIFE_S = 14 * 86400;
const USAGE_FOCUS_INTERVAL_S = 600;
const USAGE_MAX_ENTRIES = 300;
// Short enough that restarting Cinnamon (which does not disable extensions)
// loses at most a few seconds of use; the write is tiny and asynchronous.
const USAGE_SAVE_DELAY_MS = 5_000;
// A word-start name match ("Navegador Web Firefox" for "fi") trails a title
// prefix by ~350 points and an exact title leads both by ~500: regular use
// can lift the app you use over unused prefix matches, never over an exact
// name. Weak matches (inside a word, description only) get a small nudge.
const USAGE_MAX_BONUS = 400;
const USAGE_WEAK_MATCH_BONUS = 100;
let _usage = new Map();
let _usageActive = false;
let _usageDirty = false;
let _usageSaveId = 0;
let _usageLoad = null;
// Saving waits until the saved history has been merged, so a session that
// starts writing early cannot replace it with only its own events.
let _usageLoaded = false;
// Bumped whenever tracking stops: a write still in flight from an older
// generation must not leave a file behind after the history was deleted.
let _usageGeneration = 0;
let _usageWrite = null;
let _usageLastFocusApp = null;
let _usageSignals = [];
function _usagePath() {
    const cache = GLib.get_user_cache_dir?.() || GLib.get_home_dir() + '/.cache';
    return cache + '/modern-overview@mykesarria/app-usage.json';
}
function _usageNow() {
    return Math.floor((GLib.get_real_time?.() ?? Date.now() * 1000) / 1e6);
}
function _decayedUsage(record, now) {
    return record.s * Math.pow(0.5, Math.max(0, now - record.t) / USAGE_HALF_LIFE_S);
}
function _serializeUsage() {
    const now = _usageNow();
    const apps = {};
    Array.from(_usage.entries())
        .map(([id, record]) => [id, record, _decayedUsage(record, now)])
        .filter(([, , score]) => score >= 0.05)
        .sort((a, b) => b[2] - a[2])
        .slice(0, USAGE_MAX_ENTRIES)
        .forEach(([id, record, score]) => { apps[id] = [Math.round(score * 1000) / 1000, now, record.f]; });
    return JSON.stringify({ version: 1, apps });
}
function _deleteUsageFile() {
    try {
        Gio.File.new_for_path(_usagePath()).delete?.(null);
    }
    catch (e) { } // Already gone.
}
function _writeUsage(sync) {
    if (!_usageDirty || !_usageLoaded)
        return;
    _usageDirty = false;
    const path = _usagePath();
    try {
        GLib.mkdir_with_parents?.(path.slice(0, path.lastIndexOf('/')), 0o700);
        const text = _serializeUsage();
        const file = Gio.File.new_for_path(path);
        if (!sync && GLib.Bytes && file.replace_contents_bytes_async && Gio.FileCreateFlags) {
            const generation = _usageGeneration;
            const cancellable = new Gio.Cancellable();
            _usageWrite = cancellable;
            file.replace_contents_bytes_async(new GLib.Bytes(imports.byteArray.fromString(text)), null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, cancellable, (source, result) => {
                if (_usageWrite === cancellable)
                    _usageWrite = null;
                try {
                    source.replace_contents_finish?.(result);
                }
                catch (e) { }
                // Turned off while this write ran: it may have recreated the file.
                if (generation !== _usageGeneration && !_usageActive)
                    _deleteUsageFile();
            });
        }
        else {
            GLib.file_set_contents?.(path, text);
        }
    }
    catch (error) {
        global.logWarning('Modern Overview: saving app usage failed: ' + String(error));
    }
}
function _scheduleUsageSave() {
    _usageDirty = true;
    if (_usageSaveId)
        return;
    _usageSaveId = Mainloop.timeout_add(USAGE_SAVE_DELAY_MS, () => {
        _usageSaveId = 0;
        _writeUsage(false);
        return false;
    });
}
function _loadUsage() {
    const cancellable = new Gio.Cancellable();
    _usageLoad = cancellable;
    try {
        Gio.File.new_for_path(_usagePath()).load_contents_async(cancellable, (source, result) => {
            if (_usageLoad !== cancellable)
                return;
            _usageLoad = null;
            let data = null;
            let text = null;
            try {
                const [ok, bytes] = source.load_contents_finish(result);
                if (ok)
                    text = imports.byteArray.toString(bytes);
            }
            catch (e) {
                // No history yet is fine to start from. Any other read error
                // keeps the file as it is for the rest of this session.
                if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                    _markUsageLoaded();
                return;
            }
            _markUsageLoaded();
            try {
                data = JSON.parse(text ?? '');
            }
            catch (e) {
                return;
            } // Corrupt: replaced on next save.
            const apps = data && typeof data === 'object' && data.apps;
            if (!apps || typeof apps !== 'object')
                return;
            const now = _usageNow();
            for (const [id, value] of Object.entries(apps)) {
                if (!Array.isArray(value) || !_isTrackableAppId(id))
                    continue;
                const [score, time, focus] = value.map(Number);
                if (!Number.isFinite(score) || !Number.isFinite(time) || score <= 0)
                    continue;
                const loaded = { s: Math.min(score, 1e4), t: Math.min(time, now), f: Number.isFinite(focus) ? Math.min(focus, now) : 0 };
                const current = _usage.get(id);
                _usage.set(id, current
                    ? { s: _decayedUsage(current, now) + _decayedUsage(loaded, now), t: now, f: Math.max(current.f, loaded.f) }
                    : loaded);
            }
        });
    }
    catch (e) {
        _usageLoad = null;
    }
}
function _markUsageLoaded() {
    _usageLoaded = true;
    if (_usageDirty && !_usageSaveId)
        _scheduleUsageSave();
}
// Cinnamon gives windows without a .desktop file a temporary "window:N" app;
// it changes every session and can never be searched, so it is not tracked.
function _isTrackableAppId(appId) {
    return typeof appId === 'string' && appId.length > 0 && appId.length <= 240 && !appId.startsWith('window:');
}
var recordAppUsage = function recordAppUsage(appId, weight, focus = false) {
    if (!_usageActive || !_isTrackableAppId(appId))
        return;
    const now = _usageNow();
    const record = _usage.get(appId);
    if (focus && record && now - record.f < USAGE_FOCUS_INTERVAL_S)
        return;
    _usage.set(appId, {
        s: (record ? _decayedUsage(record, now) : 0) + weight,
        t: now,
        f: focus ? now : record?.f ?? 0
    });
    _scheduleUsageSave();
};
var appUsageBonus = function appUsageBonus(appId, now = _usageNow()) {
    if (!_usageActive || !appId)
        return 0;
    const record = _usage.get(appId);
    if (!record)
        return 0;
    const score = _decayedUsage(record, now);
    return score < 0.05 ? 0 : Math.min(USAGE_MAX_BONUS, Math.round(120 * Math.log2(1 + score)));
};
function _stopUsageTracking() {
    for (const [emitter, id] of _usageSignals) {
        try {
            emitter.disconnect(id);
        }
        catch (e) { }
    }
    _usageSignals = [];
    _usageLoad?.cancel();
    _usageLoad = null;
    _usageLoaded = false;
    _usageGeneration++;
    _usageLastFocusApp = null;
    if (_usageSaveId) {
        Mainloop.source_remove(_usageSaveId);
        _usageSaveId = 0;
    }
}
// Starts, keeps or stops tracking to match the setting. Turning it off
// forgets the history and deletes the file.
var syncAppUsage = function syncAppUsage() {
    const wanted = Extension.constants.preferences.appUsage !== false;
    if (wanted === _usageActive)
        return;
    if (!wanted) {
        _stopUsageTracking();
        _usageWrite?.cancel();
        _usageActive = false;
        _usageDirty = false;
        _usage = new Map();
        // Synchronous (one tiny unlink) so a quick re-enable cannot read the
        // history back before it is gone; a cancelled write that still lands
        // deletes the file again from its callback.
        _deleteUsageFile();
        return;
    }
    _usageActive = true;
    _loadUsage();
    const running = Cinnamon.AppState?.RUNNING ?? 2;
    try {
        const system = Cinnamon.AppSystem.get_default();
        const id = system.connect('app-state-changed', (_system, app) => {
            try {
                if (app.get_state() === running)
                    recordAppUsage(app.get_id(), 1);
            }
            catch (e) { }
        });
        _usageSignals.push([system, id]);
    }
    catch (e) { }
    try {
        const tracker = Cinnamon.WindowTracker.get_default();
        const display = global.display;
        const id = display.connect('notify::focus-window', () => {
            try {
                const window = display.focus_window;
                // The desktop, panels and docks are not app use.
                if (!window || !tracker.is_window_interesting(window))
                    return;
                const app = tracker.get_window_app(window);
                const id = app?.get_id() ?? null;
                // Only a change of app counts: closing the Overview or a
                // dialog hands focus back to the app that already had it.
                if (!id || id === _usageLastFocusApp)
                    return;
                _usageLastFocusApp = id;
                recordAppUsage(id, 0.25, true);
            }
            catch (e) { }
        });
        _usageSignals.push([display, id]);
    }
    catch (e) { }
};
var releaseAppUsage = function releaseAppUsage() {
    const loaded = _usageLoaded;
    _stopUsageTracking();
    _usageLoaded = loaded;
    if (_usageActive)
        _writeUsage(true);
    _usageLoaded = false;
    _usageActive = false;
    _usageDirty = false;
    _usage = new Map();
};
// Search ranking reads the clock once per query and caps weak matches.
var usageNow = _usageNow;
var weakMatchUsageBonus = USAGE_WEAK_MATCH_BONUS;
