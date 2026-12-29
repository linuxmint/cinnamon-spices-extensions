"use strict";
// overviewScene.js - The pre-built Windows scene (a pool of one). It is
// constructed hidden at a low-priority idle while Overview is closed, so an
// opening only adopts it instead of building every workspace, clone and
// overlay on the first frame's critical path. It is adopted only when its
// scene signature still matches the desktop.
const Mainloop = imports.mainloop;
const GLib = imports.gi.GLib;
const Main = imports.ui.main;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const Lifecycle = Extension.lifecycle;
const Constants = Extension.constants;
const WorkspacesView = Extension.workspacesView;
// First build after startup settles, then debounce rebuilds behind desktop
// events so a burst of window changes costs one build.
var STARTUP_DELAY = 4000;
var REBUILD_DELAY = 1500;
var OverviewScene = class OverviewScene {
    constructor(host, onSpareSettled) {
        this.view = null;
        this._signature = '';
        this._timerId = 0;
        this._idleId = 0;
        this.signals = [];
        this._host = host;
        this._onSpareSettled = onSpareSettled;
    }
    // Desktop events that can change what a freshly built scene would hold.
    // They only mark the spare dirty and debounce a rebuild; no scene work
    // runs inside the window-manager signal itself.
    connectInvalidation() {
        const dirty = () => this.markDirty();
        const watch = (emitter, names) => {
            if (!emitter)
                return;
            for (const name of names) {
                try {
                    this.signals.push({ emitter, id: emitter.connect(name, dirty) });
                }
                catch (e) { }
            }
        };
        watch(global.window_manager, ['map', 'destroy', 'minimize', 'unminimize', 'size-change', 'switch-workspace']);
        watch(global.display, ['window-created', 'grab-op-end']);
        watch(global.workspace_manager, ['notify::n-workspaces', 'workspace-added', 'workspace-removed']);
        watch(Main.layoutManager, ['monitors-changed']);
    }
    markDirty() {
        if (this._host._destroyed)
            return;
        // A visible Overview owns the live scene; it is not a spare.
        if (this._host.visible || this._host._shown || this._host._shownTemporarily)
            return;
        this.scheduleBuild(REBUILD_DELAY);
    }
    // Everything a WorkspacesView captures at construction that can change
    // without one of the signals above firing. An empty result never matches,
    // so a failure here only costs the ordinary build, never the opening.
    signature() {
        try {
            return this._computeSignature();
        }
        catch (e) {
            return '';
        }
    }
    _computeSignature() {
        const parts = [
            global.workspace_manager.n_workspaces + ':' + global.workspace_manager.get_active_workspace_index(),
            String(global.ui_scale),
            JSON.stringify(Constants.preferences)
        ];
        for (const monitor of Main.layoutManager.monitors)
            parts.push(monitor.x + ',' + monitor.y + ',' + monitor.width + ',' + monitor.height);
        // Stacking order is deliberately left out: focusing another window
        // restacks it, and _takeSpare() re-applies the current order exactly
        // as a fresh view would. Sorting keeps the signature order-free.
        const windows = [];
        for (const actor of global.get_window_actors()) {
            let window = null;
            try {
                window = actor.get_meta_window();
            }
            catch (e) { }
            if (!window || window.is_override_redirect?.())
                continue;
            const rect = window.get_frame_rect();
            windows.push([window.get_stable_sequence(), window.get_workspace()?.index() ?? -1,
                window.is_on_all_workspaces() ? 1 : 0, window.get_monitor(), window.minimized ? 1 : 0,
                rect.x, rect.y, rect.width, rect.height].join(','));
        }
        windows.sort();
        return parts.concat(windows).join('|');
    }
    scheduleBuild(delay) {
        if (this._host._destroyed)
            return;
        Lifecycle.removeSource(this._timerId);
        Lifecycle.removeSource(this._idleId);
        this._idleId = 0;
        this._timerId = Mainloop.timeout_add(delay, () => {
            this._timerId = 0;
            // Low priority: never compete with a frame, input or a window animation.
            this._idleId = Mainloop.idle_add(() => {
                this._idleId = 0;
                this._build();
                return false;
            }, GLib.PRIORITY_LOW);
            return false;
        });
    }
    // Settings are part of the signature. Rebuild a spare that has them wrong;
    // before the first one exists the startup build is still to come.
    settingsChanged() {
        if (this.view)
            this.markDirty();
    }
    cancelBuild() {
        Lifecycle.removeSource(this._timerId);
        this._timerId = 0;
        Lifecycle.removeSource(this._idleId);
        this._idleId = 0;
    }
    _build() {
        if (this._host._destroyed || this._host.visible || this._host._shown || this._host._shownTemporarily ||
            this._host.animationInProgress || this._host._teardownIdleId)
            return;
        // The previous opening's view is retired by the idle teardown first.
        if (this._host.workspacesView) {
            this.scheduleBuild(REBUILD_DELAY);
            return;
        }
        // 'map'/'destroy' also fire for tooltips, menus and short-lived
        // popups. Once the desktop is quiet again, a spare whose signature
        // still matches describes the same scene: keep it instead of
        // rebuilding every clone in the background.
        if (this._isCurrent()) {
            this._prepare();
            return;
        }
        this.destroySpare();
        let view = null;
        try {
            view = new WorkspacesView.WorkspacesView(this._host, true, true);
            view.actor.hide();
            // Parent it now so theme nodes, icons and caption metrics resolve
            // off the critical path. The root stays hidden, so nothing paints.
            this._host._group.add_actor(view.actor);
            this.view = view;
            this._signature = this.signature();
        }
        catch (error) {
            Lifecycle.destroy(view);
            this.view = null;
            global.logError('Modern Overview: could not pre-build the Windows scene', error);
        }
        this._prepare();
    }
    // Capture a few windows per idle, measure their captions one per idle, then
    // report the spare settled. An event that marks the scene dirty pauses this;
    // the next _build() goes on where it stopped or starts over.
    _prepare() {
        const view = this.view;
        let more = false;
        try {
            more = !!view && (view.buildStep() || view.warmStep());
        }
        catch (error) {
            global.logError('Modern Overview: could not prepare the Windows scene', error);
        }
        if (!more) {
            this._onSpareSettled();
            return;
        }
        this._idleId = Mainloop.idle_add(() => {
            this._idleId = 0;
            // An opening that adopted the spare does the rest itself.
            if (this.view === view)
                this._prepare();
            return false;
        }, GLib.PRIORITY_LOW);
    }
    _isCurrent() {
        return !!this.view && !this.view.staleWhileDormant && !!this._signature &&
            this._signature === this.signature();
    }
    // Returns the spare only when it still describes the current desktop. A
    // dormant view follows only titles and closed windows; wake() catches up
    // with stacking, held captures and attention. So a spare whose signature
    // still matches (a tooltip or menu came and went, or a rebuild is merely
    // pending) is as current as a fresh build.
    // `opening` tells whether the previews are about to zoom out from the desktop.
    take(opening) {
        const spare = this.view;
        if (!spare)
            return null;
        const current = this._isCurrent();
        this.view = null;
        if (!current) {
            Lifecycle.destroy(spare);
            return null;
        }
        try {
            spare.wake(opening);
        }
        catch (error) {
            Lifecycle.destroy(spare);
            return null;
        }
        return spare;
    }
    destroySpare() {
        const spare = this.view;
        this.view = null;
        this._signature = '';
        if (spare) {
            try {
                spare.destroy();
            }
            catch (error) {
                global.logError('Modern Overview: cleanup failed (spare workspaces)', error);
                Lifecycle.destroy(spare.actor);
            }
        }
    }
    // Disable: no timer, no desktop signal and no spare survive.
    release() {
        this.cancelBuild();
        for (const { emitter, id } of this.signals)
            Lifecycle.disconnect(emitter, id);
        this.signals = [];
        this.destroySpare();
    }
};
