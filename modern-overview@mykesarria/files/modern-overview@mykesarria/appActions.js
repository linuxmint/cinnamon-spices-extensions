"use strict";
// appActions.js - Launching, activating and placing applications.
const Meta = imports.gi.Meta;
const Main = imports.ui.main;
const Mainloop = imports.mainloop;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const Lifecycle = Extension.lifecycle;
const APP_DROP_WINDOW_TIMEOUT = 30_000;
const _pendingAppDrops = new Set();
var activateApp = function activateApp(app) {
    if (!app)
        return false;
    try {
        if (typeof app.activate_full === 'function')
            app.activate_full(-1, global.get_current_time());
        else if (typeof app.activate === 'function')
            app.activate();
        else if (typeof app.open_new_window === 'function')
            app.open_new_window(-1);
        else
            return false;
        if (Main.overview)
            Main.overview.hide();
        return true;
    }
    catch (e) {
        global.logError('AppGrid activate app failed', e);
        return false;
    }
};
var openNewAppWindow = function openNewAppWindow(app) {
    if (!app || typeof app.open_new_window !== 'function')
        return false;
    try {
        app.open_new_window(-1);
        if (Main.overview)
            Main.overview.hide();
        return true;
    }
    catch (e) {
        global.logError('AppGrid open new window failed', e);
        return false;
    }
};
var launchDroppedApp = function launchDroppedApp(app, workspace) {
    let launchId = 0;
    let placeId = 0;
    let timeoutId = 0;
    let windowsId = 0;
    let context = null;
    let launchedId = 0;
    let failedId = 0;
    const drop = { app, unambiguous: true, cancel };
    function destinationIndex() {
        const index = workspace.index();
        return index >= 0 && global.workspace_manager.get_workspace_by_index(index) === workspace ? index : -1;
    }
    function cancel() {
        if (!_pendingAppDrops.delete(drop))
            return;
        Lifecycle.removeSource(launchId);
        Lifecycle.removeLater(placeId);
        Lifecycle.removeSource(timeoutId);
        Lifecycle.disconnect(app, windowsId);
        Lifecycle.disconnect(context, launchedId);
        Lifecycle.disconnect(context, failedId);
    }
    for (const pending of _pendingAppDrops) {
        if (pending.app === app) {
            pending.unambiguous = false;
            drop.unambiguous = false;
        }
    }
    _pendingAppDrops.add(drop);
    launchId = Mainloop.idle_add(() => {
        launchId = 0;
        try {
            const index = destinationIndex();
            if (index < 0) {
                cancel();
                return false;
            }
            const info = Meta.is_wayland_compositor() ? app.get_app_info?.() : null;
            if (!info?.launch) {
                cancel();
                app.open_new_window(index);
                return false;
            }
            // Muffin can decline startup activation after later user input.
            // Keep placement tied to the launch while the user works elsewhere.
            const existingWindows = new Set(app.get_windows());
            let launched = false;
            let pid;
            let startupId;
            const queuePlacement = () => {
                if (!launched || placeId)
                    return;
                placeId = Meta.later_add(Meta.LaterType.BEFORE_REDRAW, () => {
                    placeId = 0;
                    try {
                        const candidates = app.get_windows().filter(window => !existingWindows.has(window) && !window.get_transient_for());
                        const match = candidates.find(window => (startupId && window.get_startup_id() === startupId) ||
                            (pid && window.get_pid() === pid));
                        // D-Bus launches may omit the PID. Infer a window only
                        // for a sole drop with one new window for this app.
                        const window = match ?? (!pid && drop.unambiguous && candidates.length === 1
                            ? candidates[0] : undefined);
                        if (window) {
                            cancel();
                            if (destinationIndex() >= 0 && window.get_workspace() !== workspace)
                                window.change_workspace(workspace);
                        }
                    }
                    catch (error) {
                        cancel();
                        global.logError('Overview app drop placement failed', error);
                    }
                    return false;
                });
            };
            windowsId = app.connect('windows-changed', queuePlacement);
            context = global.create_app_launch_context();
            // A zero activation timestamp keeps Muffin on the current workspace.
            context.set_timestamp(0);
            context.set_workspace(workspace);
            launchedId = context.connect('launched', (_context, _info, data) => {
                pid = data?.lookup_value('pid', null)?.get_int32();
                startupId = data?.lookup_value('startup-notification-id', null)?.get_string()[0];
                launched = true;
                queuePlacement();
            });
            failedId = context.connect('launch-failed', cancel);
            timeoutId = Mainloop.timeout_add(APP_DROP_WINDOW_TIMEOUT, () => {
                timeoutId = 0;
                cancel();
                return false;
            });
            if (!info.launch([], context))
                cancel();
        }
        catch (error) {
            cancel();
            global.logError('Overview app drop failed', error);
        }
        return false;
    });
};
var getAppWindows = function getAppWindows(app) {
    if (!app || typeof app.get_windows !== 'function')
        return [];
    try {
        let windows = app.get_windows();
        return windows ? Array.from(windows) : [];
    }
    catch (e) {
        return [];
    }
};
// Disabling the extension abandons placements still waiting for a window.
var cancelAppDrops = function cancelAppDrops() {
    for (const drop of _pendingAppDrops)
        drop.cancel();
};
