"use strict";
// activationController.ts - Key-agnostic Overview action state machine.
//
// Cinnamon remains responsible for deciding which physical key/shortcut,
// hot corner or applet invokes Main.overview.toggle(). This controller only
// observes repeated Overview *actions* after they reach Modern Overview.
const GLib = imports.gi.GLib;
const Mainloop = imports.mainloop;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension. Smoke
// tests load this module alone, without either importer.
const Extension = ((current = imports.ui?.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions?.['modern-overview@mykesarria'])();
// A first activation from the desktop opens Workspaces immediately. A second
// activation during this window switches directly to the application grid.
var CLOSED_SEQUENCE_DOUBLE_MS = 500;
function _monotonicMs() {
    return GLib.get_monotonic_time() / 1000;
}
function _schedule(ms, callback) {
    return Mainloop.timeout_add(ms, () => {
        callback();
        return false;
    });
}
function _cancelSource(id) {
    if (id)
        Mainloop.source_remove(id);
}
// `var` is intentional: CJS exposes top-level vars as module properties, so
// Extension.activationController.ActivationController remains compatible with
// the validated JavaScript implementation while the internals gain TS types.
var ActivationController = class ActivationController {
    constructor(options) {
        this._timeoutId = 0;
        this._deadlineMs = 0;
        this._sequence = null;
        this._destroyed = false;
        if (!options ||
            typeof options.getState !== 'function' ||
            typeof options.showWorkspaces !== 'function' ||
            typeof options.showApps !== 'function' ||
            typeof options.hide !== 'function') {
            throw new Error('ActivationController requires getState/showWorkspaces/showApps/hide callbacks');
        }
        this._getState = options.getState;
        this._showWorkspaces = options.showWorkspaces;
        this._showApps = options.showApps;
        this._hide = options.hide;
        this._closedDoubleMs = options.closedDoubleMs || CLOSED_SEQUENCE_DOUBLE_MS;
        this._now = options.now || _monotonicMs;
        this._schedule = options.schedule || _schedule;
        this._cancelSource = options.cancelSource || _cancelSource;
    }
    activate() {
        if (this._destroyed)
            return 'destroyed';
        const getState = this._getState;
        const showWorkspaces = this._showWorkspaces;
        const showApps = this._showApps;
        // These callbacks are nulled only by destroy(), which is guarded above.
        if (!getState || !showWorkspaces || !showApps)
            return 'destroyed';
        const state = getState();
        const now = this._now();
        const debug = Extension?.constants;
        if (debug?.isDebugEnabled())
            debug.debugLog('[CMO][Activation] action state=' + state +
                ' sequence=' + String(this._sequence) +
                ' remainingMs=' + Math.max(0, Math.round(this._deadlineMs - now)));
        // Apps is deliberately asymmetric: one Overview action always backs out
        // to Workspaces instead of closing the shell UI.
        if (state === 'apps') {
            this.cancel();
            showWorkspaces();
            return 'apps-to-workspaces';
        }
        // A second action while either activation sequence is alive means
        // "Applications". The physical key combination is intentionally unknown.
        if (this._sequence && now <= this._deadlineMs) {
            this.cancel();
            showApps();
            return 'double-to-apps';
        }
        // Drop stale state defensively even if a timeout callback was delayed by
        // a busy main loop.
        this.cancel();
        if (state === 'closed') {
            showWorkspaces();
            this._startSequence('from-closed', this._closedDoubleMs);
            return 'closed-to-workspaces';
        }
        // The only ambiguity we need to preserve is the double activation
        // immediately after opening from the desktop. Once that sequence has
        // expired (or explicit interaction cancelled it), a new Overview action
        // is unambiguously a close request. Delaying it by 300 ms made the
        // shortcut feel disconnected from the key press.
        const hide = this._hide;
        if (!hide)
            return 'destroyed';
        hide();
        return 'closed-from-open';
    }
    cancel() {
        if (this._timeoutId) {
            try {
                this._cancelSource(this._timeoutId);
            }
            catch (_error) { }
        }
        this._timeoutId = 0;
        this._deadlineMs = 0;
        this._sequence = null;
    }
    destroy() {
        this.cancel();
        this._destroyed = true;
        this._getState = null;
        this._showWorkspaces = null;
        this._showApps = null;
        this._hide = null;
    }
    _startSequence(sequence, durationMs) {
        this._sequence = sequence;
        this._deadlineMs = this._now() + durationMs;
        this._timeoutId = this._schedule(durationMs, () => {
            this._timeoutId = 0;
            this._deadlineMs = 0;
            this._sequence = null;
        });
    }
};
