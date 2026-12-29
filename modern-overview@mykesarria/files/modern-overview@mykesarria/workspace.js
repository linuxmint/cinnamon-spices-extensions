"use strict";
// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
const Clutter = imports.gi.Clutter;
const GLib = imports.gi.GLib;
const Mainloop = imports.mainloop;
const Meta = imports.gi.Meta;
const Cinnamon = imports.gi.Cinnamon;
const St = imports.gi.St;
const Signals = imports.signals;
const DND = imports.ui.dnd;
const Main = imports.ui.main;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const Lifecycle = Extension.lifecycle;
const Constants = Extension.constants;
const _ = Extension.constants.translate;
const GridNavigator = imports.misc.gridNavigator;
const WindowCloneModule = Extension.windowClone;
const WindowOverlayModule = Extension.windowOverlay;
const WindowMenu = Extension.windowContextMenu;
// Window previews, their chrome and their menu live in windowClone.js,
// windowOverlay.js and windowContextMenu.js.
const WindowClone = WindowCloneModule.WindowClone;
const WindowOverlay = WindowOverlayModule.WindowOverlay;
// Kept here too: the Windows view positions workspaces with these flags.
var WindowPositionFlags = WindowCloneModule.WindowPositionFlags;
const DEFAULT_SLOT_FRACTION = 0.99;
// Logical pixels; see _syncCrowding().
const MIN_ROOMY_PREVIEW_HEIGHT = 72;
function _windowArrowDirection(symbol) {
    switch (symbol) {
        case Clutter.KEY_Left:
        case Clutter.KEY_KP_Left:
            return { horizontal: true, direction: -1 };
        case Clutter.KEY_Right:
        case Clutter.KEY_KP_Right:
            return { horizontal: true, direction: 1 };
        case Clutter.KEY_Up:
        case Clutter.KEY_KP_Up:
            return { horizontal: false, direction: -1 };
        case Clutter.KEY_Down:
        case Clutter.KEY_KP_Down:
            return { horizontal: false, direction: 1 };
        default:
            return null;
    }
}
// First reveal of window captions after the opening motion. Mapping a
// caption for the first time resolves its style and paints its title and
// icon; with several windows that work lands in one frame and misses vsync on
// weak hardware. Reveal top-down within a per-frame budget instead: a fast
// machine still shows every caption in one frame, a slow one spreads
// them over a few frames, never more than OVERLAY_REVEAL_MAX_FRAMES.
const OVERLAY_REVEAL_FRAME_BUDGET_MS = 4;
const OVERLAY_REVEAL_MAX_FRAMES = 8;
const OVERLAY_REVEAL_FALLBACK_MS = 50;
var OverlayRevealQueue = class OverlayRevealQueue {
    constructor() {
        this._items = [];
        this._perFrame = 1;
        this._paintId = 0;
        this._idleId = 0;
        this._fallbackId = 0;
    }
    enqueue(monitor, clones, fade) {
        this._items = this._items.filter(item => item.monitor !== monitor);
        // _windows is bottom-to-top; the top window's caption appears first.
        for (let index = clones.length - 1; index >= 0; index--)
            this._items.push({ monitor, clone: clones[index], fade });
        this._perFrame = Math.max(1, Math.ceil(this._items.length / OVERLAY_REVEAL_MAX_FRAMES));
        this._cancelSchedule();
        // The end of the motion already fills this frame: start in the next.
        this._schedule();
    }
    cancel(monitor) {
        if (!this._items.length)
            return;
        this._items = this._items.filter(item => item.monitor !== monitor);
        if (!this._items.length)
            this._cancelSchedule();
    }
    isPending(monitor) {
        return this._items.some(item => item.monitor === monitor);
    }
    _drain() {
        const start = GLib.get_monotonic_time();
        const finished = new Set();
        let shown = 0;
        while (this._items.length) {
            if (shown >= this._perFrame &&
                (GLib.get_monotonic_time() - start) / 1000 >= OVERLAY_REVEAL_FRAME_BUDGET_MS)
                break;
            const item = this._items.shift();
            shown++;
            const { monitor, clone, fade } = item;
            if (!monitor._destroyed && !monitor.leavingOverview && monitor._windows.includes(clone))
                monitor._showWindowOverlay(clone, fade, false);
            if (!this._items.some(other => other.monitor === monitor))
                finished.add(monitor);
        }
        if (this._items.length)
            this._schedule();
        for (const monitor of finished)
            monitor._onOverlayRevealFinished();
    }
    _schedule() {
        if (this._paintId || this._idleId)
            return;
        const next = () => {
            this._cancelSchedule();
            this._idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this._idleId = 0;
                this._drain();
                return false;
            });
        };
        try {
            // One batch per painted frame, run once that frame is out.
            this._paintId = global.stage.connect('after-paint', next);
            global.stage.queue_redraw();
        }
        catch (_error) {
            this._paintId = 0;
        }
        // A stage that paints nothing still finishes the reveal.
        this._fallbackId = Mainloop.timeout_add(OVERLAY_REVEAL_FALLBACK_MS, () => {
            this._fallbackId = 0;
            next();
            return false;
        });
    }
    _cancelSchedule() {
        if (this._paintId)
            Lifecycle.disconnect(global.stage, this._paintId);
        this._paintId = 0;
        if (this._idleId)
            Mainloop.source_remove(this._idleId);
        this._idleId = 0;
        if (this._fallbackId)
            Mainloop.source_remove(this._fallbackId);
        this._fallbackId = 0;
    }
};
const overlayRevealQueue = new OverlayRevealQueue();
var WorkspaceMonitor = class WorkspaceMonitor {
    constructor(metaWorkspace, monitorIndex, workspace, initialWindows, deferWindows = false) {
        this._destroyed = false;
        this._idleIds = new Set();
        this._pendingDropRestores = new Set();
        this._resizeQueued = false;
        this._positionGeneration = 0;
        this._layoutFrozen = false;
        this._previewInputEnabled = true;
        this._overviewBackgroundPressId = 0;
        this.stickyCallbackId = 0;
        this._windows = [];
        this._emptyPlaceHolder = null;
        this._emptyPlaceholderSignature = '';
        this._windowAddedId = 0;
        this._windowRemovedId = 0;
        this._windowEnteredMonitorId = 0;
        this._windowLeftMonitorId = 0;
        this._overviewHiddenId = 0;
        this._windowsDeferred = false;
        // Windows still to capture while a deferred page is built in steps.
        this._pendingWindows = null;
        this._activatedClone = null;
        try {
            this._init(metaWorkspace, monitorIndex, workspace, initialWindows, deferWindows);
        }
        catch (error) {
            this.destroy();
            throw error;
        }
    }
    _init(metaWorkspace, monitorIndex, workspace, initialWindows, deferWindows = false) {
        this._myWorkspace = workspace;
        this.metaWorkspace = metaWorkspace;
        this._x = 0;
        this._y = 0;
        this._width = 0;
        this._height = 0;
        this._margin = 0;
        this._slotWidth = 0;
        this._layoutFrozen = false;
        this.monitorIndex = monitorIndex;
        this._monitor = Main.layoutManager.monitors[this.monitorIndex];
        this._windowOverlaysGroup = new Clutter.Group();
        // Without this the drop area will be overlapped.
        this._windowOverlaysGroup.set_size(0, 0);
        this.actor = new Clutter.Group();
        this.actor.set_size(0, 0);
        // Make the whole monitor ancestry a drop target as well. This allows
        // dropping over another window, not only over an empty background.
        this.actor._delegate = this;
        // Keep a native pick target below the windows without blending a
        // monitor-sized rectangle into each frame of the overview.
        this._dropRect = new Clutter.Actor({ reactive: true });
        this._dropRect._delegate = this;
        this._dropRect.connect('button-press-event', (actor, event) => {
            if (!Main.overview ||
                typeof Main.overview.beginWorkspaceSwipe !== 'function')
                return false;
            return Main.overview.beginWorkspaceSwipe(event, true);
        });
        this.actor.add_actor(this._dropRect);
        this.actor.add_actor(this._windowOverlaysGroup);
        this.actor.connect('destroy', this._onDestroy.bind(this));
        this._overviewBackgroundPressId = Main.overview.connect('overview-background-button-press', WindowMenu.closeContextMenu);
        this.stickyCallbackId = workspace.myView.connect('sticky-detected', (box, metaWindow) => {
            this._doAddWindow(metaWindow);
        });
        // Inactive workspaces build their previews when they enter view.
        this._windows = [];
        this._windowsDeferred = Boolean(deferWindows);
        if (!this._windowsDeferred) {
            let windows = (initialWindows ?? global.get_window_actors()).filter(this._isMyWindow, this);
            for (let i = 0; i < windows.length; i++) {
                if (this._isOverviewWindow(windows[i])) {
                    this._addWindowClone(windows[i]);
                }
            }
        }
        // Track window changes
        if (this.metaWorkspace) {
            this._windowAddedId = this.metaWorkspace.connect('window-added', this._windowAdded.bind(this));
            this._windowRemovedId = this.metaWorkspace.connect('window-removed', this._windowRemoved.bind(this));
        }
        this._windowEnteredMonitorId = global.display.connect('window-entered-monitor', this._windowEnteredMonitor.bind(this));
        this._windowLeftMonitorId = global.display.connect('window-left-monitor', this._windowLeftMonitor.bind(this));
        this._animating = false; // Indicate if windows are being repositioned
        this.leavingOverview = false;
        this._kbWindowIndex = 0; // index of the current keyboard-selected window
    }
    _getWindowNavigationCenter(clone) {
        if (!clone || !clone.actor || clone.actor.is_finalized())
            return null;
        try {
            let [x, y] = clone.actor.get_transformed_position();
            let [width, height] = clone.actor.get_transformed_size();
            if (![x, y, width, height].every(Number.isFinite) ||
                width <= 0 || height <= 0)
                return null;
            return {
                x: x + width / 2,
                y: y + height / 2
            };
        }
        catch (e) {
            return null;
        }
    }
    _selectWindowByVisualDirection(symbol) {
        let navigation = _windowArrowDirection(symbol);
        if (!navigation)
            return false;
        let { horizontal, direction } = navigation;
        let currentIndex = Math.max(0, Math.min(this._kbWindowIndex, this._windows.length - 1));
        let currentCenter = this._getWindowNavigationCenter(this._windows[currentIndex]);
        if (!currentCenter)
            return false;
        // Spatial navigation must follow what the user sees, not the logical
        // array/grid order. This matters for incomplete centered rows, such as
        // three windows arranged as two above and one below.
        let bestIndex = -1;
        let bestScore = Infinity;
        let bestPrimaryDistance = Infinity;
        let epsilon = Math.max(2, global.ui_scale || 1);
        for (let i = 0; i < this._windows.length; i++) {
            if (i === currentIndex)
                continue;
            let center = this._getWindowNavigationCenter(this._windows[i]);
            if (!center)
                continue;
            let dx = center.x - currentCenter.x;
            let dy = center.y - currentCenter.y;
            let primary = horizontal ? direction * dx : direction * dy;
            if (primary <= epsilon)
                continue;
            let cross = Math.abs(horizontal ? dy : dx);
            // Strongly prefer windows on the same visual row/column while
            // still allowing a diagonal move when the destination row is
            // incomplete. The secondary distance breaks geometric ties.
            let score = primary + cross * 2.5;
            if (score < bestScore - 0.01 ||
                (Math.abs(score - bestScore) <= 0.01 &&
                    primary < bestPrimaryDistance)) {
                bestIndex = i;
                bestScore = score;
                bestPrimaryDistance = primary;
            }
        }
        if (bestIndex < 0)
            return false;
        this.selectIndex(bestIndex);
        return true;
    }
    selectAnotherWindow(symbol) {
        let numWindows = this._windows.length;
        if (numWindows === 0)
            return false;
        // Use actual actor geometry for the arrow keys. GridNavigator assumes
        // every row starts at the same x coordinate, which reverses left/right
        // semantics on centered incomplete rows.
        if (this._selectWindowByVisualDirection(symbol))
            return true;
        let currentIndex = Math.max(0, Math.min(this._kbWindowIndex, numWindows - 1));
        let numCols = this._gridColumns(numWindows);
        let nextIndex = GridNavigator.nextIndex(numWindows, numCols, currentIndex, symbol);
        if (nextIndex < 0)
            return false;
        this.selectIndex(nextIndex);
        return true;
    }
    showActiveSelection() {
        this.selectIndex(this._kbWindowIndex);
    }
    selectIndex(index) {
        this._kbWindowIndex = index;
        let activeClone = null;
        if (index > -1 && index < this._windows.length) {
            activeClone = this._windows[this._kbWindowIndex];
        }
        this._myWorkspace.selectActiveClone(activeClone, this);
    }
    selectClone(clone) {
        this.selectIndex(this._windows.indexOf(clone));
    }
    _onCloneContextMenuRequested(clone) {
        WindowMenu.openWindowMenu(clone, () => this._myWorkspace.emit('focus-refresh-required'));
    }
    showMenuForSelectedWindow() {
        if (this._kbWindowIndex > -1 && this._kbWindowIndex < this._windows.length) {
            let window = this._windows[this._kbWindowIndex];
            this._onCloneContextMenuRequested(window);
        }
        return false;
    }
    activateSelectedWindow() {
        if (this._kbWindowIndex > -1 && this._kbWindowIndex < this._windows.length) {
            this._onCloneActivated(this._windows[this._kbWindowIndex], global.get_current_time());
            return true;
        }
        return false;
    }
    closeSelectedWindow() {
        if (this._kbWindowIndex > -1 && this._kbWindowIndex < this._windows.length) {
            this._windows[this._kbWindowIndex].closeWindow();
        }
    }
    moveSelectedWindowToNextMonitor() {
        if (this._kbWindowIndex > -1 && this._kbWindowIndex < this._windows.length) {
            let monitorCount = Main.layoutManager.monitors.length;
            if (monitorCount < 2)
                return;
            let nextIndex = (this._windows[this._kbWindowIndex].metaWindow.get_monitor() + monitorCount + 1) % monitorCount;
            this._windows[this._kbWindowIndex].metaWindow.move_to_monitor(nextIndex);
        }
    }
    setGeometry(x, y, width, height, margin) {
        // Monitor/workarea data normally comes from Muffin, but hotplug and
        // transient allocation updates can briefly surface incomplete values.
        // Follow KWin's robustness principle: layout input may be hostile, the
        // window picker must still terminate with finite, positive geometry.
        const finite = (value, fallback) => Number.isFinite(value) ? value : fallback;
        this._x = finite(x, 0);
        this._y = finite(y, 0);
        this._width = Math.max(1, finite(width, 1));
        this._height = Math.max(1, finite(height, 1));
        this._margin = Math.max(0, Math.min(finite(margin, 0), Math.max(0, Math.min(this._width, this._height) / 2 - 0.5)));
        // Window and monitor actors use screen-relative coordinates inside a
        // zero-sized fixed container, so the drop target must use them too.
        this._dropRect.set_position(this._x, this._y);
        this._dropRect.set_size(this._width, this._height);
    }
    _getMotionCenter() {
        const monitor = Main.layoutManager.monitors[this.monitorIndex];
        if (monitor && Number.isFinite(monitor.x) && Number.isFinite(monitor.y) &&
            Number.isFinite(monitor.width) && Number.isFinite(monitor.height) &&
            monitor.width > 0 && monitor.height > 0)
            return [monitor.x + monitor.width / 2,
                monitor.y + monitor.height / 2];
        return [this._x + this._width / 2, this._y + this._height / 2];
    }
    setLayoutFrozen(frozen) {
        this._layoutFrozen = !!frozen;
    }
    setPreviewInputEnabled(enabled) {
        this._previewInputEnabled = enabled;
        for (const clone of this._windows) {
            // Native DND owns the held actor until drag-end. Only suspend
            // previews that could start a *new* drag during scene motion.
            if (!clone.inDrag)
                clone.actor.reactive = enabled;
        }
    }
    _getDropOperation(source) {
        if (!source || !source.metaWindow || !this.metaWorkspace)
            return null;
        let metaWindow = source.metaWindow;
        let fromMonitor = metaWindow.get_monitor();
        let movingMonitor = fromMonitor !== this.monitorIndex;
        let workspacesOnlyOnPrimary = false;
        try {
            workspacesOnlyOnPrimary = Meta.prefs_get_workspaces_only_on_primary();
        }
        catch (e) { }
        let movingWorkspace = metaWindow.get_workspace() !== this.metaWorkspace;
        if (metaWindow.is_on_all_workspaces())
            movingWorkspace = true;
        // On secondary monitors with workspaces-only-on-primary enabled,
        // workspace changes do not have a visual meaning; monitor moves still do.
        if (workspacesOnlyOnPrimary &&
            this.monitorIndex !== Main.layoutManager.primaryIndex)
            movingWorkspace = false;
        if (!movingWorkspace && !movingMonitor)
            return null;
        return {
            metaWindow: metaWindow,
            movingWorkspace: movingWorkspace,
            movingMonitor: movingMonitor
        };
    }
    handleDragOver(source, actor, x, y, time) {
        if (source === Main.xdndHandler)
            return DND.DragMotionResult.CONTINUE;
        if (this._canDropApplication(source))
            return DND.DragMotionResult.COPY_DROP;
        return this._getDropOperation(source)
            ? DND.DragMotionResult.MOVE_DROP
            : DND.DragMotionResult.CONTINUE;
    }
    handleDragOut() {
        // Kept for DND's recentDropTarget lifecycle. No visual highlight yet.
    }
    _restoreDraggedActor(source, actor) {
        let draggable = source ? source._draggable : null;
        if (!draggable || !actor || actor.is_finalized())
            return;
        // Cinnamon DND leaves position, scale and opacity owned by the drop
        // target on a successful drag when restoreOnSuccess=false. Reparenting
        // the actor without restoring those local coordinates interprets its
        // uiGroup/stage coordinates inside the workspace container and can
        // paint one frame far above/off the Overview before relayout catches up.
        Lifecycle.removeTransitions(actor);
        let parent = draggable._dragOrigParent;
        if (parent && !parent.is_finalized())
            global.reparentActor(actor, parent);
        const origX = Number(draggable._dragOrigX);
        const origY = Number(draggable._dragOrigY);
        const origScale = Number(draggable._dragOrigScale);
        if (Number.isFinite(origX) && Number.isFinite(origY))
            actor.set_position(origX, origY);
        actor.translation_x = 0;
        actor.translation_y = 0;
        if (Number.isFinite(origScale) && origScale > 0)
            actor.set_scale(origScale, origScale);
        const origOpacity = Number(draggable._dragOrigOpacity);
        actor.opacity = Number.isFinite(origOpacity) ? origOpacity : 255;
    }
    acceptDrop(source, actor, x, y, time) {
        if (this._destroyed)
            return false;
        const app = source?.app;
        if (app && this._canDropApplication(source)) {
            Extension.appActions.launchDroppedApp(app, this.metaWorkspace);
            return true;
        }
        let operation = this._getDropOperation(source);
        if (!operation)
            return false;
        // The replacement clone flies from where the window was released.
        if (operation.movingMonitor || operation.movingWorkspace) {
            try {
                const [dropX, dropY] = actor.get_transformed_position();
                const [dropWidth, dropHeight] = actor.get_transformed_size();
                this._myWorkspace.myView.noteDropOrigin?.(operation.metaWindow, { x: dropX, y: dropY, width: dropWidth, height: dropHeight });
            }
            catch (e) { }
        }
        // Restore the clone to its original parent before DND reports success.
        // The actual Meta.Window move is deferred until DND releases its grab.
        this._restoreDraggedActor(source, actor);
        const draggedClone = source;
        draggedClone._acceptedTransferPending = true;
        actor.opacity = 0;
        const restoreSource = () => {
            this._pendingDropRestores.delete(restoreSource);
            draggedClone._acceptedTransferPending = false;
            if (draggedClone._destroyed || draggedClone.actor.is_finalized() ||
                draggedClone.myContainer._destroyed)
                return;
            draggedClone.actor.opacity = 255;
            draggedClone.myContainer.positionWindows(0);
        };
        this._pendingDropRestores.add(restoreSource);
        // Complete Cinnamon's DND cleanup before workspace-changed can
        // destroy the source clone. This avoids re-entrancy into _dragComplete.
        let targetMonitor = this.monitorIndex;
        let targetWorkspace = this.metaWorkspace;
        this._queueIdle(() => {
            let metaWindow = operation.metaWindow;
            try {
                if (operation.movingMonitor)
                    metaWindow.move_to_monitor(targetMonitor);
                if (operation.movingWorkspace) {
                    if (metaWindow.is_on_all_workspaces())
                        metaWindow.unstick();
                    metaWindow.change_workspace(targetWorkspace);
                }
            }
            catch (e) {
                global.logError('Overview window drop failed', e);
            }
            finally {
                // Unsticking can retain the source clone instead of replacing it.
                restoreSource();
            }
            return false;
        });
        return true;
    }
    _canDropApplication(source) {
        return typeof source?.app?.open_new_window === 'function' &&
            source === this._myWorkspace.myView._dragSource &&
            (!Meta.prefs_get_workspaces_only_on_primary() || this.monitorIndex === Main.layoutManager.primaryIndex);
    }
    _lookupIndex(metaWindow) {
        for (let i = 0; i < this._windows.length; i++) {
            if (this._windows[i].metaWindow == metaWindow) {
                return i;
            }
        }
        return -1;
    }
    isEmpty() {
        return this._windows.length === 0;
    }
    isDeferred() {
        return this._windowsDeferred;
    }
    // Captures windows until the deadline (monotonic us). Returns whether some
    // are left; the page stays deferred until then.
    materializeStep(windows, deadline) {
        if (this._destroyed || !this._windowsDeferred)
            return false;
        this._pendingWindows ??= windows.filter(window => this._isMyWindow(window) && this._isOverviewWindow(window));
        try {
            while (this._pendingWindows.length) {
                const window = this._pendingWindows.shift();
                // It may have closed since the previous step.
                if (window.is_finalized() || !window.get_meta_window())
                    continue;
                const clone = this._addWindowClone(window);
                this._myWorkspace.myView.noteWindowArrival(clone.metaWindow);
                if (this._pendingWindows.length && GLib.get_monotonic_time() >= deadline)
                    return true;
            }
        }
        catch (error) {
            for (const clone of this._windows)
                Lifecycle.destroy(clone);
            this._windows = [];
            this._pendingWindows = null;
            throw error;
        }
        this._pendingWindows = null;
        this._windowsDeferred = false;
        return false;
    }
    ensureMaterialized(windows, stackIndices, positionNow) {
        if (this._destroyed || !this._windowsDeferred)
            return;
        this.materializeStep(windows, Infinity);
        // Match the initial layout order before mapping, including new pages reached during DND.
        this.syncStacking(stackIndices);
        if (positionNow) {
            const wasFrozen = this._layoutFrozen;
            this._layoutFrozen = false;
            try {
                this.positionWindows(WindowPositionFlags.INITIAL);
            }
            finally {
                this._layoutFrozen = wasFrozen;
            }
            if (!this._myWorkspace.actor.visible)
                this.hideWindowsOverlays();
            this._updateEmptyPlaceholder();
        }
    }
    /**
     * _getSlotGeometry:
     * @slot: A layout slot
     *
     * Returns: the screen-relative [x, y, width, height]
     * of a given window layout slot.
     */
    _getSlotGeometry(slot) {
        let [xCenter, yCenter, xFraction, yFraction] = slot;
        let width = (this._width - this._margin * 2) * xFraction;
        let height = (this._height - this._margin * 2) * yFraction;
        let x = this._x + this._margin + xCenter * (this._width - this._margin * 2) - width / 2;
        let y = this._y + this._margin + yCenter * (this._height - this._margin * 2) - height / 2;
        return [x, y, width, height];
    }
    /**
     * _computeWindowLayout:
     * @metaWindow: A #MetaWindow
     * @slot: A layout slot
     *
     * Given a window and slot to fit it in, compute its
     * screen-relative [x, y, scale] where scale applies
     * to both X and Y directions.
     */
    _computeWindowLayout(metaWindow, slot, overlay = null, frameRect = null, chromeHeights = null) {
        let [x, y, width, height] = this._getSlotGeometry(slot);
        let rect = frameRect ?? metaWindow.get_frame_rect();
        let topBorder = 0, bottomBorder = 0, leftBorder = 0, rightBorder = 0;
        // Measure each window's own overlay. Reusing the first window's
        // caption/chrome made mixed rows subtly crooked after the larger
        // icon+title identity block was introduced.
        if (overlay) {
            [topBorder, bottomBorder] = chromeHeights ?? overlay.chromeHeights();
            [leftBorder, rightBorder] = overlay.chromeWidths();
        }
        let scale = Math.max(0.01, Math.min(Math.max(1, width - leftBorder - rightBorder) / Math.max(1, rect.width), Math.max(1, height - topBorder - bottomBorder) / Math.max(1, rect.height), 1.0));
        x = Math.floor(x + (width - scale * rect.width - rightBorder + leftBorder) / 2);
        y = Math.floor(y + (height - scale * rect.height - bottomBorder + topBorder) / 2);
        return [x, y, scale];
    }
    _alignWindowRows(slots, targets, frameRects, chromeHeights = null) {
        if (!slots.length || slots.length !== targets.length)
            return;
        // Preserve the alpha42 square-ish slot distribution and its full use
        // of the workarea. Alignment is a second pass only: it never changes
        // row/column count or compacts windows toward the monitor centre.
        const rows = new Map();
        for (let i = 0; i < slots.length; i++) {
            const key = slots[i][1];
            const members = rows.get(key) ?? [];
            members.push(i);
            rows.set(key, members);
        }
        for (const members of rows.values()) {
            if (!members.length)
                continue;
            const [, slotY, , slotHeight] = this._getSlotGeometry(slots[members[0]]);
            let maxTop = 0;
            let maxBottom = 0;
            let maxPreviewHeight = 0;
            for (const index of members) {
                const clone = this._windows[index];
                const overlay = clone?.overlay ?? null;
                if (overlay) {
                    const [top, bottom] = chromeHeights?.[index] ?? overlay.chromeHeights();
                    maxTop = Math.max(maxTop, top);
                    maxBottom = Math.max(maxBottom, bottom);
                }
                const rect = frameRects[index];
                if (!rect)
                    continue;
                maxPreviewHeight = Math.max(maxPreviewHeight, Math.max(1, rect.height) * targets[index][2]);
            }
            const contentTop = slotY + maxTop;
            const contentBottom = slotY + slotHeight - maxBottom;
            const usableHeight = Math.max(1, contentBottom - contentTop);
            const previewHeight = Math.min(maxPreviewHeight, usableHeight);
            const baseline = Math.max(contentTop + previewHeight, Math.min(contentBottom, contentTop + (usableHeight + previewHeight) / 2));
            // Bottom-align only within the row. Window aspect ratio and slot
            // centre stay untouched, but preview bottoms, icons and titles now
            // form a clean horizontal reading line instead of a staircase.
            for (const index of members) {
                const rect = frameRects[index];
                if (!rect)
                    continue;
                const renderedHeight = Math.max(1, rect.height) * targets[index][2];
                targets[index][1] = Math.round(baseline - renderedHeight);
            }
        }
    }
    /**
     * positionWindows:
     * @flags:
     *  INITIAL - this is the initial positioning of the windows.
     *  ANIMATE - Indicates that we need animate changing position.
     */
    positionWindows(flags) {
        if (Main.expo.visible || this._layoutFrozen || this._windowsDeferred)
            return;
        if (this.metaWorkspace == null || this.metaWorkspace === global.workspace_manager.get_active_workspace())
            WindowMenu.closeContextMenu();
        let initialPositioning = flags & WindowPositionFlags.INITIAL;
        let animate = flags & WindowPositionFlags.ANIMATE;
        const [centerX, centerY] = this._getMotionCenter();
        let clones = this._windows;
        // Keep alpha42's space-efficient square-ish distribution. Compute all
        // targets together only so previews in the same row can share one
        // visual baseline without changing the slot geometry.
        let slots = this._computeAllWindowSlots(clones.length);
        // Use one Meta geometry snapshot per window for the whole layout pass.
        // A first-map resize can otherwise supply different dimensions to the
        // fit and row-alignment stages of the same arrangement.
        const frameRects = clones.map(clone => clone.metaWindow.get_frame_rect());
        // Reuse measurements within this pass; the next pass rechecks theme/font/scale.
        const chromeHeights = clones.map(clone => clone.overlay?.chromeHeights(false) ?? [0, 0]);
        this._syncCrowding(slots, chromeHeights);
        let targets = clones.map((clone, index) => this._computeWindowLayout(clone.metaWindow, slots[index], clone.overlay, frameRects[index], chromeHeights[index]));
        this._alignWindowRows(slots, targets, frameRects, chromeHeights);
        let currentWorkspace = global.workspace_manager.get_active_workspace();
        let isOnCurrentWorkspace = this.metaWorkspace == null || this.metaWorkspace == currentWorkspace;
        const generation = ++this._positionGeneration;
        const buttonLayout = Meta.prefs_get_button_layout();
        const buttonSide = buttonLayout?.left_buttons?.includes(Meta.ButtonFunction.CLOSE)
            ? St.Side.LEFT
            : St.Side.RIGHT;
        const animatedClones = clones.filter(clone => !clone.inDrag && !clone._is_transferred_window &&
            !clone._acceptedTransferPending);
        let remaining = animatedClones.length;
        const animatePositions = !!animate && isOnCurrentWorkspace && remaining > 0;
        const transitionDuration = initialPositioning
            ? Constants.MOTION.overviewWindowMove
            : Constants.ANIMATION_TIME;
        const entranceMode = animatePositions && initialPositioning && this._useLightweightWindowMotion()
            ? Clutter.AnimationMode.EASE_OUT_CUBIC
            : Constants.MOTION.overviewWindowTravelMode;
        const coveredWindows = animatePositions && initialPositioning
            ? this._getLightweightX11CoveredWindows()
            : null;
        this._animating = animatePositions;
        // Chrome ownership is per clone. A transferred DND window is already
        // placed at its stable destination and should regain pointer feedback
        // immediately even while neighbouring previews animate to make room.
        for (const clone of clones) {
            if (clone.inDrag || clone._acceptedTransferPending)
                continue;
            if (clone._is_transferred_window) {
                clone._positionAnimating = false;
                clone._handoffAnimating = false;
                continue;
            }
            clone._positionAnimating = animatePositions;
            // H5: Mark the initial handoff phase so _onRealWindowSizeChanged can
            // distinguish it from new-window animations and safely defer refreshes.
            clone._handoffAnimating = !!(animatePositions && initialPositioning && !clone._is_new_window);
        }
        for (let i = clones.length - 1; i >= 0; --i) {
            let clone = clones[i];
            // Keep its slot reserved, but never write workspace coordinates
            // into the actor while DND owns it in Main.uiGroup. This also
            // covers native cancellation until snap-back emits drag-end.
            if (clone.inDrag || clone._acceptedTransferPending)
                continue;
            let metaWindow = clone.metaWindow;
            let overlay = clone.overlay;
            let [x, y, scale] = targets[i];
            clone._slotScale = scale;
            clone._hoverScaled = false;
            clone._hoverDx = 0;
            clone._hoverDy = 0;
            clone.setPrivacyScale(scale);
            if (clone._is_transferred_window && this._flyFromDrop(clone, x, y, scale, isOnCurrentWorkspace, generation))
                continue;
            if (clone._is_transferred_window) {
                // Existing DND/workspace/monitor transfers are not newly-born
                // windows. Land the replacement clone directly in the computed
                // slot so it cannot grow from scale 0 or travel from an arbitrary
                // corner after the pointer is released.
                Lifecycle.removeTransitions(clone.actor);
                clone.actor.set_position(x, y);
                clone.actor.translation_x = 0;
                clone.actor.translation_y = 0;
                clone.actor.set_scale(scale, scale);
                overlay?.border.set_scale(1, 1);
                clone.actor.opacity = 255;
                clone.emit('position-settled');
                clone._is_transferred_window = false;
                clone._is_new_window = false;
                clone._positionAnimating = false;
                this._showWindowOverlay(clone, isOnCurrentWorkspace, false);
                continue;
            }
            // A pass that lands a preview exactly where its visible caption
            // was laid out (a drop back in place, a relayout that moved
            // nothing) keeps that caption: hiding, re-measuring and fading it
            // in again is the bulk of a drop frame on slow hardware. Title and
            // theme changes reset _overlayPreparedGeneration, forcing a layout.
            const [width, height] = clone.actor.get_size();
            const geometryKey = overlay && this._slotWidth
                ? [x, y, scale, width, height, this._slotWidth, buttonSide,
                    overlay._styleGeometrySignature].join(',')
                : '';
            const inPlace = Number(clone.actor.x) === x && Number(clone.actor.y) === y &&
                !clone.actor.translation_x && !clone.actor.translation_y &&
                clone.actor.scale_x === scale && clone.actor.scale_y === scale &&
                clone.actor.opacity === 255;
            // An animated pass (a drop restoring hover geometry) has nothing to
            // tween for a preview already resting in its slot: settle it like an
            // immediate pass instead of hiding its caption for an empty motion.
            const animateClone = !!animate && isOnCurrentWorkspace &&
                !(inPlace && !initialPositioning && !clone._is_new_window &&
                    Lifecycle.showsOnWorkspace(metaWindow));
            if (animatePositions && !animateClone) {
                clone._positionAnimating = false;
                clone._handoffAnimating = false;
                remaining--;
            }
            const keepCaption = !!geometryKey && !animateClone && inPlace &&
                !overlay._hidden && clone._overlayPreparedGeneration !== -1 &&
                clone._overlayGeometryKey === geometryKey;
            if (keepCaption) {
                clone._overlayPreparedGeneration = generation;
            }
            else {
                if (overlay)
                    overlay.hide();
                // The destination is already known before the tween starts. Lay
                // out hidden caption/border chrome now, rather than doing every
                // preferred-size/theme lookup in the clone-completion frame.
                // A later layout pass gets a new generation and refreshes it.
                clone._overlayGeometryKey = '';
                if (overlay && this._slotWidth) {
                    if (!overlay._styleGeometrySignature && overlay._parentActor.get_stage())
                        overlay._syncStyleMetrics();
                    overlay.updatePositions(x, y, scale * width, scale * height, this._slotWidth, buttonSide);
                    clone._overlayPreparedGeneration = generation;
                    clone._overlayGeometryKey = [x, y, scale, width, height, this._slotWidth,
                        buttonSide, overlay._styleGeometrySignature].join(',');
                }
            }
            // A first-map resize may request an immediate layout while the
            // birth/relayout tween is still active. Retire that tween before
            // assigning new geometry so an old completion cannot restore
            // stale chrome or move the clone again.
            let visualX = Number(clone.actor.x) + (Number(clone.actor.translation_x) || 0);
            let visualY = Number(clone.actor.y) + (Number(clone.actor.translation_y) || 0);
            Lifecycle.removeTransitions(clone.actor);
            if (animateClone) {
                const showing = Lifecycle.showsOnWorkspace(metaWindow);
                // The tweens retired above may include the fade of a window born
                // a moment ago: without a new one it would stay transparent.
                if (!showing || clone._is_new_window || clone.actor.opacity !== 255) {
                    if (initialPositioning || clone._is_new_window) {
                        clone.actor.opacity = 0;
                        clone.actor.scale_x = 0;
                        clone.actor.scale_y = 0;
                        // Growing around the final slot confines repainting to that preview's area.
                        const growInSlot = initialPositioning && metaWindow.minimized;
                        visualX = growInSlot ? x + clone.actor.width * scale / 2 : centerX;
                        visualY = growInSlot ? y + clone.actor.height * scale / 2 : centerY;
                    }
                    // Make the window slightly transparent to indicate it's hidden
                    Constants.ease(clone.actor, {
                        opacity: 255,
                        duration: initialPositioning && !showing ? 280 : transitionDuration,
                        mode: Constants.MOTION.overviewWindowEnterMode
                    });
                }
                // x/y are layout properties in Clutter. Pin the final layout
                // once, and ease only paint-space translation and scale so
                // each compositor frame does not request a new allocation.
                clone.actor.set_position(x, y);
                clone.actor.translation_x = visualX - x;
                clone.actor.translation_y = visualY - y;
                let motionMode = Constants.MOTION.moveMode;
                if (initialPositioning) {
                    motionMode = showing ? entranceMode : Constants.MOTION.overviewWindowTravelMode;
                    if (showing && !clone._is_new_window && coveredWindows?.has(metaWindow))
                        motionMode = Clutter.AnimationMode.EASE_OUT_EXPO;
                }
                Constants.ease(clone.actor, {
                    translation_x: 0,
                    translation_y: 0,
                    scale_x: scale,
                    scale_y: scale,
                    duration: initialPositioning && !showing ? 280 : transitionDuration,
                    mode: motionMode,
                    onComplete: () => {
                        if (this._destroyed || this.leavingOverview ||
                            generation !== this._positionGeneration)
                            return;
                        clone._positionAnimating = false;
                        clone._handoffAnimating = false;
                        // H5: A size notification deferred during the animation
                        // must now be flushed — the actor is at its final slot.
                        if (clone._refreshDeferredByAnimation)
                            clone._flushCloneRefresh();
                        // The initial handoff still owns chrome visibility.
                        // Do not map every hidden overlay in the same frame
                        // as the final clone tweens; _showDone reveals them.
                        if (!initialPositioning || !Main.overview.animationInProgress)
                            this._showWindowOverlay(clone, false, false);
                        if (--remaining === 0) {
                            this._animating = false;
                            // During the initial desktop handoff, chrome belongs
                            // to the settled Overview, not to the moving window.
                            // Overview._showDone() reveals overlays after all
                            // entrance timing has completed.
                            if (initialPositioning && Main.overview.animationInProgress)
                                this.hideWindowsOverlays();
                            else
                                this.showWindowsOverlays();
                        }
                        clone.emit('position-settled');
                    }
                });
            }
            else {
                clone._positionAnimating = false;
                clone._handoffAnimating = false;
                clone.actor.set_position(x, y);
                clone.actor.translation_x = 0;
                clone.actor.translation_y = 0;
                clone.actor.set_scale(scale, scale);
                overlay?.border.set_scale(1, 1);
                clone.actor.opacity = 255;
                clone.emit('position-settled');
                if (clone._refreshDeferredByAnimation)
                    clone._flushCloneRefresh();
                this._showWindowOverlay(clone, isOnCurrentWorkspace, false);
            }
            clone._is_new_window = false;
        }
        // Every preview of an animated pass may already rest in its slot.
        if (animatePositions && remaining === 0) {
            this._animating = false;
            this.showWindowsOverlays();
            return;
        }
        if (!animatePositions)
            this._animating = false;
        if (!animatePositions && clones.length &&
            !this._myWorkspace.myView.isDragInProgress())
            this.showWindowsOverlays();
    }
    // With many windows the icon and title under each preview take more room
    // than the preview itself (44 of 136 px with 40 windows at 1080p). There the
    // icon moves onto the preview's lower edge, as in GNOME, and the preview
    // gets that height.
    _syncCrowding(slots, chromeHeights) {
        if (!slots.length)
            return;
        const [top, bottom] = chromeHeights[0];
        const crowded = this._getSlotGeometry(slots[0])[3] - top - bottom < Constants.px(MIN_ROOMY_PREVIEW_HEIGHT);
        this._windows.forEach(({ overlay }, index) => {
            overlay?.setCompact(crowded);
            if (overlay && crowded)
                chromeHeights[index][1] -= overlay.compactGain();
        });
    }
    // A window dropped here from another monitor or workspace: its clone
    // starts where the dragged image was released and settles into its slot
    // with the neighbours, instead of the image vanishing at the pointer and
    // the clone appearing in its slot a frame later.
    _flyFromDrop(clone, x, y, scale, onCurrent, generation) {
        const origin = this._myWorkspace.myView.takeDropOrigin?.(clone.metaWindow);
        const width = Number(clone.actor.width) || 0;
        if (!origin || !onCurrent || !Main.animations_enabled || !(width > 0))
            return false;
        const parent = clone.actor.get_parent();
        const [ok, localX, localY] = parent?.transform_stage_point?.(origin.x, origin.y) ?? [false, 0, 0];
        if (!ok || !Number.isFinite(localX) || !Number.isFinite(localY))
            return false;
        const startScale = origin.width / width;
        if (!(startScale > 0) || !Number.isFinite(startScale))
            return false;
        Lifecycle.removeTransitions(clone.actor);
        clone._is_transferred_window = false;
        clone._is_new_window = false;
        clone._positionAnimating = true;
        clone._handoffAnimating = false;
        clone.overlay?.hide();
        clone._overlayGeometryKey = '';
        clone.actor.set_position(x, y);
        clone.actor.translation_x = localX - x;
        clone.actor.translation_y = localY - y;
        clone.actor.set_scale(startScale, startScale);
        clone.overlay?.border.set_scale(1, 1);
        clone.actor.opacity = 255;
        Constants.ease(clone.actor, {
            translation_x: 0,
            translation_y: 0,
            scale_x: scale,
            scale_y: scale,
            duration: Constants.ANIMATION_TIME,
            mode: Constants.MOTION.moveMode,
            onComplete: () => {
                if (this._destroyed || clone._destroyed || this.leavingOverview ||
                    generation !== this._positionGeneration)
                    return;
                clone._positionAnimating = false;
                if (clone._refreshDeferredByAnimation)
                    clone._flushCloneRefresh();
                this._showWindowOverlay(clone, true, false);
                clone.emit('position-settled');
            }
        });
        return true;
    }
    resetStackOrder() {
        this._stackedOnce = false;
    }
    syncStacking(stackIndices) {
        if (this._windowsDeferred)
            return;
        // Only on the first invocation do we want to affect the
        // permanent sort order. After that, we don't want major
        // upheavals to the sort order.
        let clones = !this._stackedOnce ? this._windows : this._windows.slice();
        this._stackedOnce = true;
        clones.sort(function (a, b) {
            let minimizedA = a.metaWindow.minimized ? 1 : 0;
            let minimizedB = b.metaWindow.minimized ? 1 : 0;
            let minimizedDiff = minimizedA - minimizedB;
            const seqA = stackIndices[a.metaWindow.get_stable_sequence()] ?? Number.MAX_SAFE_INTEGER;
            const seqB = stackIndices[b.metaWindow.get_stable_sequence()] ?? Number.MAX_SAFE_INTEGER;
            return minimizedDiff || (seqA - seqB);
        });
        let below = this._dropRect;
        for (let i = clones.length - 1; i >= 0; i--) {
            let clone = clones[i];
            clone.setStackAbove(below);
            below = clone.actor;
        }
        // Keep the activated/focused clone on top during Overview exit even if a
        // queued 'restacked' callback fires before the X11 raise settles.
        if (this.leavingOverview || this._activatedClone)
            this._promoteExitClone(this._getExitFrontClone());
    }
    _getExitFrontClone() {
        const isEligible = (clone) => !!clone && !clone._destroyed && !clone.inDrag &&
            clone.actor && !clone.actor.is_finalized() &&
            clone.actor.get_parent() === this.actor &&
            this._windows.includes(clone) &&
            Lifecycle.showsOnWorkspace(clone.metaWindow);
        if (isEligible(this._activatedClone))
            return this._activatedClone;
        const focusWindow = global.display?.focus_window ?? null;
        if (focusWindow) {
            const focused = this._windows.find(c => c.metaWindow === focusWindow);
            if (isEligible(focused ?? null))
                return focused ?? null;
        }
        return null;
    }
    _useLightweightWindowMotion() {
        // Spend more of the handoff painting the previews at smaller scales.
        return Constants.preferences.lightweight && Constants.preferences.livePreviews &&
            Meta.is_wayland_compositor() &&
            this._windows.filter(clone => Lifecycle.showsOnWorkspace(clone.metaWindow)).length > 1;
    }
    _getLightweightX11CoveredWindows() {
        if (!Constants.preferences.lightweight || !Constants.preferences.livePreviews ||
            Meta.is_wayland_compositor() || this._windows.length < 2)
            return null;
        const focus = global.display.focus_window;
        if (!focus?.maximized_horizontally || !focus.maximized_vertically ||
            focus.get_monitor() !== this.monitorIndex || !Lifecycle.showsOnWorkspace(focus))
            return null;
        const stack = global.display.sort_windows_by_stacking?.(this._windows.map(clone => clone.metaWindow));
        const foreground = stack?.indexOf(focus) ?? -1;
        if (!stack || foreground <= 0)
            return null;
        const bounds = focus.get_frame_rect();
        // Finish more of the covered previews' shrinking while they are still behind focus.
        return new Set(stack.slice(0, foreground).filter(window => {
            if (window.is_above?.())
                return false;
            const frame = window.get_frame_rect();
            return frame.x >= bounds.x && frame.y >= bounds.y &&
                frame.x + frame.width <= bounds.x + bounds.width &&
                frame.y + frame.height <= bounds.y + bounds.height;
        }));
    }
    _promoteExitClone(frontClone) {
        if (!frontClone || frontClone._destroyed || frontClone.inDrag ||
            !this.actor || this.actor.is_finalized())
            return;
        const actor = frontClone.actor;
        if (!actor || actor.is_finalized() || actor.get_parent() !== this.actor)
            return;
        const frontIsAbove = Boolean(frontClone.metaWindow.is_above?.());
        const cloneByActor = new Map();
        for (const clone of this._windows) {
            if (clone !== frontClone && !clone._destroyed && !clone.inDrag && clone.actor)
                cloneByActor.set(clone.actor, clone);
        }
        if (cloneByActor.size === 0)
            return;
        const children = this.actor.get_children();
        const actorIndex = children.indexOf(actor);
        for (let i = children.length - 1; i >= 0; i--) {
            const sibling = children[i];
            const siblingClone = cloneByActor.get(sibling);
            if (!siblingClone)
                continue;
            if (!frontIsAbove && siblingClone.metaWindow.is_above?.())
                continue;
            if (actorIndex < i)
                this.actor.set_child_above_sibling(actor, sibling);
            break;
        }
    }
    _showWindowOverlay(clone, fade, refreshFocus = true) {
        // Prevent showing overlay now. Sometimes called during animations
        if (clone._positionAnimating || clone.inDrag || clone._acceptedTransferPending ||
            !clone.overlay ||
            this._myWorkspace.myView.isDragInProgress())
            return;
        if (this._slotWidth) {
            // This is a little messy and complicated because when we
            // start the fade-in we may not have done the final positioning
            // of the workspaces. (Tweener doesn't necessarily finish
            // all animations before calling onComplete callbacks.)
            // So we need to manually compute where the window will
            // be after the workspace animation finishes.
            let [cloneX, cloneY] = clone.actor.get_position();
            let [cloneWidth, cloneHeight] = clone.actor.get_size();
            const restScale = clone.getRestScale();
            cloneWidth = restScale * cloneWidth;
            cloneHeight = restScale * cloneHeight;
            if (clone._overlayPreparedGeneration !== this._positionGeneration) {
                clone.overlay.updatePositions(cloneX, cloneY, cloneWidth, cloneHeight, this._slotWidth);
                clone._overlayPreparedGeneration = this._positionGeneration;
                clone._overlayGeometryKey = '';
            }
            if (fade)
                clone.overlay.fadeIn();
            else
                clone.overlay.show();
            if (refreshFocus)
                this._myWorkspace.emit('focus-refresh-required');
        }
    }
    _showAllOverlays(paced = false) {
        let currentWorkspace = global.workspace_manager.get_active_workspace();
        let fade = this.metaWorkspace == null || this.metaWorkspace === currentWorkspace;
        if (paced && this._windows.length > 1) {
            overlayRevealQueue.enqueue(this, this._windows, fade);
            return;
        }
        overlayRevealQueue.cancel(this);
        for (let clone of this._windows) {
            this._showWindowOverlay(clone, fade, false);
        }
        this._onOverlayRevealFinished();
    }
    _onOverlayRevealFinished() {
        if (this._destroyed)
            return;
        if (!this._animating && this._windows.length &&
            !this._myWorkspace.myView.isDragInProgress())
            this._myWorkspace.emit('focus-refresh-required');
    }
    // A key pressed during the paced reveal marks its window at once.
    revealSelected(clone) {
        if (overlayRevealQueue.isPending(this) && this._windowOverlaysGroup.visible)
            this._showWindowOverlay(clone, true, false);
    }
    showWindowsOverlays(paced = false) {
        if (this.leavingOverview || this._windowOverlaysGroup.is_finalized())
            return;
        if (this._myWorkspace.myView.isDragInProgress()) {
            overlayRevealQueue.cancel(this);
            this._windowOverlaysGroup.hide();
            return;
        }
        this._windowOverlaysGroup.show();
        // A paced reveal already in progress keeps its order.
        if (overlayRevealQueue.isPending(this))
            return;
        this._showAllOverlays(paced);
    }
    hideWindowsOverlays() {
        overlayRevealQueue.cancel(this);
        if (this._windowOverlaysGroup.visible)
            this._windowOverlaysGroup.hide();
    }
    _updateEmptyPlaceholder() {
        if (this._windowsDeferred || this._windows.length > 0 || this._myWorkspace.myView.sliding) {
            this._emptyPlaceHolder?.hide();
            return;
        }
        if (!this._emptyPlaceHolder) {
            const label = new St.Label({ text: _("No open windows") });
            label.clutter_text.set_line_wrap(true);
            this._emptyPlaceHolder = new St.Bin({
                style_class: 'cmo-empty-workspace',
                child: label,
                important: true
            });
            this.actor.insert_child_below(this._emptyPlaceHolder, null);
        }
        const placeholder = this._emptyPlaceHolder;
        let font = '';
        try {
            font = placeholder.get_theme_node?.()?.get_font?.()?.to_string?.() ?? '';
        }
        catch (_e) { }
        const signature = [this._x, this._y, this._width, this._height, global.ui_scale, font].join(':');
        if (signature !== this._emptyPlaceholderSignature) {
            this._emptyPlaceholderSignature = signature;
            // St defers styles until a widget is mapped: the message would be
            // measured in the default font and then cut short in its own.
            placeholder.get_first_child()?.ensure_style?.();
            placeholder.set_width(-1);
            const width = Math.max(1, Math.min(this._width * 0.9, placeholder.get_preferred_width(-1)[1]));
            const height = Math.max(1, Math.min(this._height, placeholder.get_preferred_height(width)[1]));
            placeholder.set_size(width, height);
            const x = this._x + Math.floor((this._width - width) / 2);
            const y = this._y + Math.floor((this._height - height) / 2);
            placeholder.set_position(x, y);
        }
        placeholder.show();
    }
    _doRemoveWindow(metaWin) {
        const dormant = this._myWorkspace.myView.dormant;
        if (this._windowsDeferred && !dormant)
            return;
        let win = metaWin.get_compositor_private();
        if (dormant && this._pendingWindows && !(win && this._isMyWindow(win))) {
            // A window that closes without an animation is reported after its
            // actor was destroyed, which then no longer knows its window.
            const left = this._pendingWindows.filter(actor => actor !== win && !actor.is_finalized() && actor.get_meta_window() !== metaWin);
            if (left.length !== this._pendingWindows.length)
                this._myWorkspace.myView.staleWhileDormant = true;
            this._pendingWindows = left;
        }
        // find the position of the window in our list
        let index = this._lookupIndex(metaWin);
        if (index == -1)
            return;
        // Check if window still should be here
        if (win && this._isMyWindow(win))
            return;
        let clone = this._windows[index];
        this._windows.splice(index, 1);
        if (index < this._kbWindowIndex)
            this._kbWindowIndex--;
        if (this._kbWindowIndex >= this._windows.length) {
            this._kbWindowIndex = this._windows.length - 1;
        }
        // Removing a different preview must retain the selected window, even
        // when that selection belongs to another monitor.
        if (this._myWorkspace._activeClone === clone) {
            if (this._windows.length)
                this.showActiveSelection();
            else
                this._myWorkspace.selectNextNonEmptyMonitor(this.monitorIndex - 1, 1);
        }
        clone.destroy();
        if (dormant) {
            // The remaining previews keep their desktop frames. The window may
            // come back before the next opening, without its preview.
            this._myWorkspace.myView.staleWhileDormant = true;
            return;
        }
        // Cinnamon shows no preview for a dialog while it shows its window. One
        // that stays after that window closed needs its own, once Muffin has
        // dropped the relation.
        this._queueIdle(() => {
            for (const window of this.metaWorkspace?.list_windows() ?? [])
                if (window.get_compositor_private())
                    this._doAddWindow(window);
        });
        if (this.isEmpty()) {
            // Closing the last preview leaves the launcher available for the
            // next task, just like removing a window outside the Overview.
            this._updateEmptyPlaceholder();
        }
        else {
            let animate = Main.animations_enabled;
            this.positionWindows(animate ? WindowPositionFlags.ANIMATE : 0);
        }
    }
    _doAddWindow(metaWin) {
        if (this._destroyed || this.leavingOverview || this._windowsDeferred)
            return;
        const view = this._myWorkspace.myView;
        if (view.dormant) {
            // A new window changes the scene signature by itself; one that was
            // there when the scene was built may not.
            if (view._knownWindows.has(metaWin))
                view.staleWhileDormant = true;
            return;
        }
        let win = metaWin.get_compositor_private();
        if (!win) {
            // Newly-created windows are added to a workspace before
            // the compositor finds out about them...
            this._queueIdle(() => {
                if (this.actor &&
                    metaWin.get_compositor_private() &&
                    metaWin.get_workspace() === this.metaWorkspace)
                    this._doAddWindow(metaWin);
                return false;
            });
            return;
        }
        // We might have the window in our list already if it was on all workspaces and
        // now was moved to this workspace
        if (this._lookupIndex(metaWin) != -1) {
            return;
        }
        if (!this._isMyWindow(win) || !this._isOverviewWindow(win)) {
            return;
        }
        const mapped = !!this.actor.get_stage();
        const transferred = mapped && this._myWorkspace.myView.noteWindowArrival(metaWin);
        this._addWindowClone(win, mapped, transferred);
        this._updateEmptyPlaceholder();
        if (mapped) {
            this._myWorkspace.myView?._queueRestack?.();
            let animate = Main.animations_enabled;
            this.positionWindows(animate ? WindowPositionFlags.ANIMATE : 0);
        }
    }
    _windowAdded(metaWorkspace, metaWin) {
        this._doAddWindow(metaWin);
    }
    _windowRemoved(metaWorkspace, metaWin) {
        this._doRemoveWindow(metaWin);
    }
    _windowEnteredMonitor(metaDisplay, monitorIndex, metaWin) {
        if (monitorIndex === this.monitorIndex) {
            this._doAddWindow(metaWin);
        }
    }
    _windowLeftMonitor(metaDisplay, monitorIndex, metaWin) {
        if (monitorIndex === this.monitorIndex) {
            this._doRemoveWindow(metaWin);
        }
    }
    // check for maximized windows on the workspace
    hasMaximizedWindows() {
        for (let i = 0; i < this._windows.length; i++) {
            let metaWindow = this._windows[i].metaWindow;
            if (Lifecycle.showsOnWorkspace(metaWindow) &&
                metaWindow.maximized_horizontally &&
                metaWindow.maximized_vertically)
                return true;
        }
        return false;
    }
    // Animate the full-screen to Overview transition.
    zoomToOverview() {
        let animate = Main.animations_enabled;
        // Position and scale the windows.
        if (Main.overview.animationInProgress && animate)
            this.positionWindows(WindowPositionFlags.ANIMATE | WindowPositionFlags.INITIAL);
        else
            this.positionWindows(WindowPositionFlags.INITIAL);
        this._updateEmptyPlaceholder();
    }
    // Animates the return from Overview mode
    zoomFromOverview(onMotionComplete = null) {
        let currentWorkspace = global.workspace_manager.get_active_workspace();
        this.leavingOverview = true;
        this._positionGeneration++;
        this._animating = false;
        this.hideWindowsOverlays();
        // Ensure the focused/activated clone starts the exit zoom above other
        // normal clones even if Muffin/X11 emits 'restacked' asynchronously.
        // Hover can lift a preview independently of the focused window.
        // Restore its desktop stacking before the clones start overlapping.
        if (this._windows.some(clone => clone._hoverRaised))
            this.syncStacking(this._myWorkspace.myView._getStackIndices(global.get_window_actors()));
        else
            this._promoteExitClone(this._getExitFrontClone());
        // A reversed close followed by another close must not leak the
        // earlier 'hidden' handler (it would run _doneLeavingOverview twice).
        if (this._overviewHiddenId)
            Lifecycle.disconnect(Main.overview, this._overviewHiddenId);
        this._overviewHiddenId = Main.overview.connect('hidden', this._doneLeavingOverview.bind(this));
        if (this.metaWorkspace != null && this.metaWorkspace != currentWorkspace) {
            onMotionComplete?.();
            return;
        }
        let animate = Main.animations_enabled;
        const [centerX, centerY] = this._getMotionCenter();
        if (!animate) {
            onMotionComplete?.();
            return;
        }
        let remaining = this._windows.length;
        if (remaining === 0)
            onMotionComplete?.();
        const exitCurve = this._useLightweightWindowMotion() ? [
            new imports.gi.Graphene.Point({ x: 0.73, y: 0 }),
            new imports.gi.Graphene.Point({ x: 0.915, y: 1 })
        ] : null;
        const settleClone = () => {
            if (--remaining === 0)
                onMotionComplete?.();
        };
        // Position and scale the windows.
        for (let i = 0; i < this._windows.length; i++) {
            let clone = this._windows[i];
            clone._handoffAnimating = false;
            const showing = Lifecycle.showsOnWorkspace(clone.metaWindow);
            // A window can move without resizing while Overview is open.
            // Match its current frame instead of the last clone-size refresh.
            const frame = clone.metaWindow.get_frame_rect();
            const targetX = showing ? frame.x : centerX;
            const targetY = showing ? frame.y : centerY;
            const visualX = Number(clone.actor.x) + (Number(clone.actor.translation_x) || 0);
            const visualY = Number(clone.actor.y) + (Number(clone.actor.translation_y) || 0);
            Lifecycle.removeTransitions(clone.actor);
            clone.actor.set_position(targetX, targetY);
            clone.actor.translation_x = visualX - targetX;
            clone.actor.translation_y = visualY - targetY;
            if (showing) {
                Constants.ease(clone.actor, {
                    translation_x: 0,
                    translation_y: 0,
                    scale_x: 1.0,
                    scale_y: 1.0,
                    opacity: 255,
                    duration: Constants.MOTION.overviewWindowExit,
                    mode: Constants.MOTION.overviewWindowTravelMode,
                    onComplete: settleClone
                });
                if (exitCurve) {
                    // Delay the large redraws, then ease out before the desktop handoff.
                    for (const property of ['translation-x', 'translation-y', 'scale-x', 'scale-y'])
                        clone.actor.get_transition(property)?.set_cubic_bezier_progress?.(...exitCurve);
                }
            }
            else {
                // The window is hidden, make it shrink and fade it out
                Constants.ease(clone.actor, {
                    scale_x: 0,
                    scale_y: 0,
                    translation_x: 0,
                    translation_y: 0,
                    opacity: 0,
                    duration: 260,
                    mode: Constants.MOTION.overviewWindowTravelMode,
                    onComplete: settleClone
                });
            }
        }
        if (this._emptyPlaceHolder?.visible) {
            Constants.ease(this._emptyPlaceHolder, {
                opacity: 0,
                duration: Constants.MOTION.overviewWindowExit,
                mode: Constants.MOTION.overviewExitMode
            });
        }
    }
    cancelLeavingOverview() {
        if (this._overviewHiddenId) {
            Lifecycle.disconnect(Main.overview, this._overviewHiddenId);
            this._overviewHiddenId = 0;
        }
        this.leavingOverview = false;
        this._activatedClone = null;
        this._positionGeneration++;
        this._animating = false;
        for (const clone of this._windows) {
            if (clone.inDrag)
                continue;
            clone._positionAnimating = false;
            clone._handoffAnimating = false;
            Lifecycle.removeTransitions(clone.actor);
            if (clone._refreshDeferredByAnimation)
                clone._flushCloneRefresh();
        }
        Lifecycle.removeTransitions(this._emptyPlaceHolder);
    }
    _queueIdle(callback) {
        if (this._destroyed)
            return;
        const id = Mainloop.idle_add(() => {
            this._idleIds.delete(id);
            if (!this._destroyed)
                callback();
            return false;
        });
        this._idleIds.add(id);
    }
    destroy() {
        if (this._destroyed)
            return;
        this._onDestroy();
        Lifecycle.destroy(this._windowOverlaysGroup);
        Lifecycle.destroy(this._dropRect);
        Lifecycle.destroy(this.actor);
    }
    _onDestroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this.leavingOverview = true;
        this._activatedClone = null;
        overlayRevealQueue.cancel(this);
        for (const id of this._idleIds)
            Mainloop.source_remove(id);
        this._idleIds.clear();
        for (const restoreSource of this._pendingDropRestores)
            restoreSource();
        WindowMenu.closeContextMenu(undefined, false);
        if (this.actor)
            this.actor._delegate = null;
        if (this._dropRect)
            this._dropRect._delegate = null;
        if (this._overviewHiddenId) {
            Lifecycle.disconnect(Main.overview, this._overviewHiddenId);
            this._overviewHiddenId = 0;
        }
        Lifecycle.removeTransitions(this.actor);
        if (this._overviewBackgroundPressId > 0) {
            Lifecycle.disconnect(Main.overview, this._overviewBackgroundPressId);
            this._overviewBackgroundPressId = 0;
        }
        Lifecycle.disconnect(this._myWorkspace?.myView, this.stickyCallbackId);
        Lifecycle.disconnect(this.metaWorkspace, this._windowAddedId);
        Lifecycle.disconnect(this.metaWorkspace, this._windowRemovedId);
        Lifecycle.disconnect(global.display, this._windowEnteredMonitorId);
        Lifecycle.disconnect(global.display, this._windowLeftMonitorId);
        // Usually, the windows will be destroyed automatically with
        // their parent (this.actor), but we might have a zoomed window
        // which has been reparented to the stage - _windows[0] holds
        // the desktop window, which is never reparented
        for (let w = 0; w < this._windows.length; w++)
            Lifecycle.destroy(this._windows[w]);
        this._windows = [];
    }
    // Sets this.leavingOverview flag to false.
    _doneLeavingOverview() {
        this.leavingOverview = false;
        this._activatedClone = null;
    }
    // Tests if @win belongs to this workspace
    _isMyWindow(win) {
        return (this.metaWorkspace == null || Main.isWindowActorDisplayedOnWorkspace(win, this.metaWorkspace.index()) && (!win.get_meta_window() || win.get_meta_window().get_monitor() == this.monitorIndex));
    }
    // Tests if @win should be shown in the Overview
    _isOverviewWindow(win) {
        return Main.isInteresting(win.get_meta_window());
    }
    // Create a clone of a (non-desktop) window and add it to the window list
    _addWindowClone(win, stageHidden = false, transferred = false) {
        let clone = new WindowClone(win, this);
        this._windows.push(clone);
        try {
            const initiallyHidden = stageHidden || this._myWorkspace.myView._windowOverlaysSuppressed;
            const overlay = new WindowOverlay(clone, this._windowOverlaysGroup, initiallyHidden);
            if (stageHidden) {
                // A mapped destination clone must never paint its stale desktop
                // coordinates before the Overview layout knows its target. Existing
                // windows moved by DND are staged separately from truly new app
                // windows: transfers land directly in their final slot, while only
                // real new windows keep the grow/fade entrance animation.
                clone._is_transferred_window = transferred;
                clone._is_new_window = !transferred;
                clone.actor.opacity = 0;
            }
            clone.connect('workspace-changed', () => {
                this._doRemoveWindow(clone.metaWindow);
                if (clone.metaWindow.is_on_all_workspaces()) {
                    // Muffin appears not to broadcast when a window turns sticky
                    this._myWorkspace.myView.emit('sticky-detected', clone.metaWindow);
                }
            });
            clone.connect('activated', this._onCloneActivated.bind(this));
            clone.connect('context-menu-requested', this._onCloneContextMenuRequested.bind(this));
            clone.connect('size-changed', () => {
                if (this._resizeQueued || this._destroyed || this.leavingOverview)
                    return;
                this._resizeQueued = true;
                this._queueIdle(() => {
                    this._resizeQueued = false;
                    if (!this.leavingOverview)
                        this.positionWindows(0);
                });
            });
            clone.connect('drag-begin', (source, time) => {
                this.selectClone(clone);
                this.hideWindowsOverlays();
                this._myWorkspace.myView.beginDrag(clone, time);
            });
            clone.connect('drag-end', () => {
                this._myWorkspace.myView.endDrag(clone);
                if (!this.leavingOverview && !this.actor.is_finalized())
                    this.positionWindows(0);
            });
            this.actor.add_actor(clone.actor);
            overlay.connect('selected', this.selectClone.bind(this, clone));
            clone.overlay = overlay;
            clone.actor.reactive = this._previewInputEnabled;
            return clone;
        }
        catch (error) {
            this._windows.splice(this._windows.indexOf(clone), 1);
            clone.destroy();
            throw error;
        }
    }
    // A near-square grid; on a portrait monitor the longer side holds the rows.
    _gridColumns(numberOfWindows) {
        const side = Math.ceil(Math.sqrt(numberOfWindows));
        return this._height > this._width ? Math.ceil(numberOfWindows / side) : side;
    }
    _computeAllWindowSlots(numberOfWindows) {
        if (numberOfWindows <= 0)
            return [];
        let gridWidth = this._gridColumns(numberOfWindows);
        let gridHeight = Math.ceil(numberOfWindows / gridWidth);
        let xFraction = DEFAULT_SLOT_FRACTION / gridWidth;
        let yFraction = DEFAULT_SLOT_FRACTION / gridHeight;
        this._slotWidth = Math.floor(xFraction * (this._width - this._margin * 2));
        // Arrange the windows in a grid pattern.
        let slots = [];
        for (let i = 0; i < numberOfWindows; i++) {
            let xCenter = (0.5 + i % gridWidth) / gridWidth;
            let yCenter = (0.5 + Math.floor(i / gridWidth)) / gridHeight;
            slots[i] = [xCenter, yCenter, xFraction, yFraction];
        }
        /* Shift last row to the center by adding half the unused space to
           the x-coordinate (this usually does just 0, 1 or 2 iterations) */
        let slots_last_row = numberOfWindows % gridWidth;
        let remaining_space = 1 - slots_last_row / gridWidth;
        for (let i = slots.length - slots_last_row; i < slots.length; i++) {
            slots[i][0] += remaining_space / 2;
        }
        return slots;
    }
    _onCloneActivated(clone, time) {
        this._activatedClone = clone;
        this._promoteExitClone(clone);
        let wsIndex = undefined;
        if (this.metaWorkspace)
            wsIndex = this.metaWorkspace.index();
        const activeWsIndex = global.workspace_manager.get_active_workspace_index();
        Main.activateWindow(clone.metaWindow, time, wsIndex);
        // Cinnamon's Main.activateWindow returns early without hiding Overview
        // when switching to a different workspace index.
        if (wsIndex !== undefined && wsIndex !== activeWsIndex && Main.overview?.visible)
            Main.overview.hide();
    }
};
Signals.addSignalMethods(WorkspaceMonitor.prototype);
var Workspace = class Workspace {
    constructor(metaWorkspace, view, initialWindows, deferWindows = false) {
        this._destroyed = false;
        this._monitors = [];
        this._keyboardNavigation = false;
        try {
            this._init(metaWorkspace, view, initialWindows, deferWindows);
        }
        catch (error) {
            this.destroy();
            throw error;
        }
    }
    _init(metaWorkspace, view, initialWindows, deferWindows = false) {
        this.metaWorkspace = metaWorkspace;
        this.myView = view;
        this.actor = new Clutter.Group();
        this.actor.set_size(0, 0);
        this._monitors = [];
        this._activeClone = null;
        this.currentMonitorIndex = Main.layoutManager.primaryIndex;
        const windowActors = initialWindows ?? global.get_window_actors();
        Main.layoutManager.monitors.forEach((monitor, ix) => {
            let m = new WorkspaceMonitor(metaWorkspace, ix, this, windowActors, deferWindows);
            this._monitors.push(m);
            m.setGeometry(monitor.x, monitor.y, monitor.width, monitor.height, monitor.width * .01);
            this.actor.add_actor(m.actor);
        });
        this.connect('focus-refresh-required', () => {
            if (this._destroyed)
                return;
            if (this._keyboardNavigation || this._activeClone?.overlay?._pointerHovered)
                this.selectNextNonEmptyMonitor(this.currentMonitorIndex - 1, 1);
            else
                this._syncPassiveSelection();
        });
    }
    _syncPassiveSelection() {
        if (this._destroyed)
            return;
        const pos = this.findNextNonEmptyMonitor(this.currentMonitorIndex - 1, 1);
        if (!this._monitors[pos])
            return;
        this.currentMonitorIndex = pos;
        const monitor = this._monitors[pos];
        if (monitor._windows.length > 0) {
            if (monitor._kbWindowIndex < 0 || monitor._kbWindowIndex >= monitor._windows.length)
                monitor._kbWindowIndex = 0;
        }
        else {
            monitor._kbWindowIndex = -1;
        }
        const clone = monitor._kbWindowIndex >= 0 ? (monitor._windows[monitor._kbWindowIndex] ?? null) : null;
        if (this._activeClone && this._activeClone !== clone)
            this._activeClone.overlay?.setSelected(false);
        this._activeClone = clone;
    }
    findNextNonEmptyMonitor(start, increment) {
        let pos = start;
        for (let i = 0; i < this._monitors.length; ++i) {
            pos = (this._monitors.length + pos + increment) % this._monitors.length;
            if (!this._monitors[pos].isEmpty()) {
                return pos;
            }
        }
        return this.currentMonitorIndex || 0;
    }
    selectNextNonEmptyMonitor(start, increment) {
        this.selectMonitor(this.findNextNonEmptyMonitor(start || 0, increment));
    }
    selectMonitor(index) {
        if (this._destroyed || !this._monitors[index])
            return;
        this.currentMonitorIndex = index;
        this._monitors[this.currentMonitorIndex].showActiveSelection();
    }
    selectActiveClone(clone, wsMonitor) {
        let current = this._activeClone;
        if (clone) {
            this.currentMonitorIndex = wsMonitor.monitorIndex;
        }
        this._activeClone = clone;
        if (current !== this._activeClone) {
            if (current) {
                current.overlay?.setSelected(false);
            }
            wsMonitor.emit('selection-changed');
        }
        // We might have left the focused clone, hiding the overlay,
        // and entered it again to show it.
        if (this._activeClone) {
            this._activeClone.overlay?.setSelected(true);
            wsMonitor.revealSelected(this._activeClone);
        }
        this._focusKeyboardSelection();
    }
    // Keyboard selection moves real key focus to the preview, as GNOME does,
    // so screen readers announce the window. Key presses still bubble from
    // the preview to WorkspacesView, which owns navigation. Pointer hover and
    // focus owned elsewhere (search entry, menus) are left alone.
    _focusKeyboardSelection() {
        const clone = this._activeClone;
        if (this._destroyed)
            return;
        if (!this._keyboardNavigation) {
            this._releaseStalePreviewFocus(clone);
            return;
        }
        if (!clone || clone._destroyed)
            return;
        const viewActor = this.myView?.actor;
        const actor = clone.actor;
        if (!viewActor || !actor || actor.is_finalized() || !actor.mapped || !viewActor.contains(actor))
            return;
        const stage = global.stage;
        const focus = stage.get_key_focus();
        if (focus === actor)
            return;
        if (focus && focus !== stage && !viewActor.contains(focus))
            return;
        try {
            actor.grab_key_focus();
        }
        catch (_error) { }
    }
    // After the pointer takes the selection, a preview that still holds key
    // focus from earlier arrow keys would keep being announced. Hand focus
    // back to WorkspacesView, which still routes the next arrow from the new
    // selection. Focus outside the view (search entry, menus) is untouched.
    _releaseStalePreviewFocus(selected) {
        const viewActor = this.myView?.actor;
        if (!viewActor || viewActor.is_finalized() || !viewActor.mapped)
            return;
        const focus = global.stage.get_key_focus();
        if (!focus || focus === viewActor || !viewActor.contains(focus) ||
            !(focus._delegate instanceof WindowClone) || focus === selected?.actor)
            return;
        try {
            viewActor.grab_key_focus();
        }
        catch (_error) { }
    }
    _onKeyPress(actor, event) {
        let modifiers = Cinnamon.get_event_state(event);
        let symbol = event.get_key_symbol();
        let keycode = event.get_key_code();
        let ctrlAltMask = Clutter.ModifierType.CONTROL_MASK | Clutter.ModifierType.MOD1_MASK;
        // This relies on the fact that Clutter.ModifierType is the same as Gdk.ModifierType
        let action = global.display.get_keybinding_action(keycode, modifiers);
        if ((symbol === Clutter.KEY_ISO_Left_Tab || symbol === Clutter.KEY_Tab) && !(modifiers & ctrlAltMask)) {
            this._keyboardNavigation = true;
            let increment = symbol === Clutter.KEY_ISO_Left_Tab ? -1 : 1;
            this.selectNextNonEmptyMonitor(this.currentMonitorIndex, increment);
            return true;
        }
        let activeMonitor = this._monitors[this.currentMonitorIndex];
        if (!activeMonitor)
            return false;
        const navigationModifiers = ctrlAltMask |
            Clutter.ModifierType.MOD4_MASK | Clutter.ModifierType.SUPER_MASK;
        if (!(modifiers & navigationModifiers) && (symbol === Clutter.KEY_Menu ||
            (symbol === Clutter.KEY_F10 &&
                (modifiers & Clutter.ModifierType.SHIFT_MASK)))) {
            this._keyboardNavigation = true;
            activeMonitor.showMenuForSelectedWindow();
            return true;
        }
        if (!(modifiers & navigationModifiers) &&
            (symbol === Clutter.KEY_Page_Up || symbol === Clutter.KEY_KP_Page_Up ||
                symbol === Clutter.KEY_Page_Down || symbol === Clutter.KEY_KP_Page_Down)) {
            const direction = symbol === Clutter.KEY_Page_Up ||
                symbol === Clutter.KEY_KP_Page_Up ? -1 : 1;
            const manager = global.workspace_manager;
            const target = manager.get_active_workspace_index() + direction;
            if (target >= 0 && target < manager.n_workspaces) {
                if (this._keyboardNavigation) {
                    const targetWorkspace = this.myView?.getWorkspaceByIndex?.(target);
                    if (targetWorkspace)
                        targetWorkspace._keyboardNavigation = true;
                }
                manager.get_workspace_by_index(target)?.activate(global.get_current_time());
            }
            return true;
        }
        if (!(modifiers & navigationModifiers) &&
            (symbol === Clutter.KEY_Home || symbol === Clutter.KEY_KP_Home ||
                symbol === Clutter.KEY_End || symbol === Clutter.KEY_KP_End)) {
            this._keyboardNavigation = true;
            const windows = activeMonitor._windows.length;
            if (windows > 0)
                activeMonitor.selectIndex(symbol === Clutter.KEY_Home ||
                    symbol === Clutter.KEY_KP_Home ? 0 : windows - 1);
            return true;
        }
        if ((symbol === Clutter.KEY_m || symbol === Clutter.KEY_M || symbol === Clutter.KEY_space) &&
            (modifiers & Clutter.ModifierType.MOD1_MASK) && !(modifiers & Clutter.ModifierType.CONTROL_MASK)) {
            this._keyboardNavigation = true;
            activeMonitor.showMenuForSelectedWindow();
            return true;
        }
        if (action === Meta.KeyBindingAction.CLOSE ||
            symbol === Clutter.KEY_w && modifiers & Clutter.ModifierType.CONTROL_MASK) {
            activeMonitor.closeSelectedWindow();
            return true;
        }
        if ((symbol === Clutter.KEY_m || symbol === Clutter.KEY_M) && modifiers & Clutter.ModifierType.CONTROL_MASK) {
            this._keyboardNavigation = true;
            activeMonitor.moveSelectedWindowToNextMonitor();
            return true;
        }
        if (symbol === Clutter.KEY_Return ||
            symbol === Clutter.KEY_KP_Enter ||
            symbol === Clutter.KEY_space) {
            if (activeMonitor.activateSelectedWindow()) {
                return true;
            }
            Main.overview.hide();
            return true;
        }
        if (modifiers & ctrlAltMask) {
            return false;
        }
        if (_windowArrowDirection(symbol)) {
            const wasKeyboard = this._keyboardNavigation;
            this._keyboardNavigation = true;
            if (!wasKeyboard && activeMonitor._windows.length > 0 && !this._activeClone?.overlay?._isSelected) {
                activeMonitor.showActiveSelection();
                return true;
            }
            // At the edge nothing is selected anew, but the keyboard now owns
            // the selection the pointer made: announce that window.
            if (!this.selectAnotherWindow(symbol))
                this._focusKeyboardSelection();
            return true;
        }
        return this.selectAnotherWindow(symbol);
    }
    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._monitors.forEach(monitor => Lifecycle.destroy(monitor));
        this._monitors = [];
        this.disconnectAll();
        Lifecycle.destroy(this.actor);
    }
    _selectWindowAcrossMonitors(symbol) {
        let navigation = _windowArrowDirection(symbol);
        let source = this._monitors[this.currentMonitorIndex];
        if (!navigation || !source || source.isEmpty())
            return false;
        // A window can be slightly higher/lower than its neighbor on a
        // side-by-side monitor. Its center alone must not turn Up/Down into a
        // cross-monitor move (or Left/Right across vertically stacked screens).
        // First require the destination monitor itself to lie on the requested
        // axis, with overlap on the perpendicular axis.
        const sourceBounds = Main.layoutManager.monitors[this.currentMonitorIndex];
        if (!sourceBounds ||
            ![sourceBounds.x, sourceBounds.y, sourceBounds.width, sourceBounds.height].every(Number.isFinite) ||
            sourceBounds.width <= 0 || sourceBounds.height <= 0)
            return false;
        let sourceIndex = Math.max(0, Math.min(source._kbWindowIndex, source._windows.length - 1));
        let currentCenter = source._getWindowNavigationCenter(source._windows[sourceIndex]);
        if (!currentCenter)
            return false;
        let bestMonitor = -1;
        let bestWindow = -1;
        let bestScore = Infinity;
        let bestPrimary = Infinity;
        let epsilon = Math.max(2, global.ui_scale || 1);
        for (let monitorIndex = 0; monitorIndex < this._monitors.length; monitorIndex++) {
            if (monitorIndex === this.currentMonitorIndex)
                continue;
            const targetBounds = Main.layoutManager.monitors[monitorIndex];
            if (!targetBounds ||
                ![targetBounds.x, targetBounds.y, targetBounds.width, targetBounds.height].every(Number.isFinite) ||
                targetBounds.width <= 0 || targetBounds.height <= 0)
                continue;
            const crossOverlap = navigation.horizontal
                ? Math.min(sourceBounds.y + sourceBounds.height, targetBounds.y + targetBounds.height) -
                    Math.max(sourceBounds.y, targetBounds.y)
                : Math.min(sourceBounds.x + sourceBounds.width, targetBounds.x + targetBounds.width) -
                    Math.max(sourceBounds.x, targetBounds.x);
            if (crossOverlap <= epsilon)
                continue;
            const monitorDistance = navigation.horizontal
                ? navigation.direction > 0
                    ? targetBounds.x - (sourceBounds.x + sourceBounds.width)
                    : sourceBounds.x - (targetBounds.x + targetBounds.width)
                : navigation.direction > 0
                    ? targetBounds.y - (sourceBounds.y + sourceBounds.height)
                    : sourceBounds.y - (targetBounds.y + targetBounds.height);
            if (monitorDistance < -epsilon)
                continue;
            let monitor = this._monitors[monitorIndex];
            for (let windowIndex = 0; windowIndex < monitor._windows.length; windowIndex++) {
                let center = monitor._getWindowNavigationCenter(monitor._windows[windowIndex]);
                if (!center)
                    continue;
                let dx = center.x - currentCenter.x;
                let dy = center.y - currentCenter.y;
                let primary = navigation.horizontal
                    ? navigation.direction * dx : navigation.direction * dy;
                if (primary <= epsilon)
                    continue;
                let cross = Math.abs(navigation.horizontal ? dy : dx);
                let score = primary + cross * 2.5;
                if (score < bestScore - 0.01 ||
                    (Math.abs(score - bestScore) <= 0.01 &&
                        primary < bestPrimary)) {
                    bestMonitor = monitorIndex;
                    bestWindow = windowIndex;
                    bestScore = score;
                    bestPrimary = primary;
                }
            }
        }
        if (bestMonitor < 0)
            return false;
        this._monitors[bestMonitor].selectIndex(bestWindow);
        return true;
    }
    selectAnotherWindow(symbol) {
        let monitor = this._monitors[this.currentMonitorIndex];
        if (!monitor)
            return false;
        if (_windowArrowDirection(symbol)) {
            if (monitor._selectWindowByVisualDirection(symbol))
                return true;
            if (this._selectWindowAcrossMonitors(symbol))
                return true;
            // The native index fallback wraps at a grid edge, potentially
            // moving left for a Right press (and treats keypad arrows
            // differently). A spatial key with no destination stays put.
            return false;
        }
        return monitor.selectAnotherWindow(symbol);
    }
    zoomFromOverview(onMotionComplete = null) {
        let remaining = this._monitors.length;
        if (remaining === 0) {
            onMotionComplete?.();
            return;
        }
        for (const monitor of this._monitors) {
            monitor.zoomFromOverview(() => {
                if (--remaining === 0)
                    onMotionComplete?.();
            });
        }
    }
    isDeferred() {
        return this._monitors.some(monitor => monitor.isDeferred());
    }
    materializeStep(deadline) {
        if (this._destroyed || !this.isDeferred())
            return false;
        const windows = global.get_window_actors();
        return this._monitors.some(monitor => monitor.materializeStep(windows, deadline));
    }
    ensureMaterialized(positionNow = true) {
        if (this._destroyed || !this.isDeferred())
            return;
        const windows = global.get_window_actors();
        const stackIndices = this.myView._getStackIndices(windows);
        for (const monitor of this._monitors)
            monitor.ensureMaterialized(windows, stackIndices, positionNow);
    }
    zoomToOverview() {
        if (this._destroyed)
            return;
        this.ensureMaterialized(false);
        this._monitors.forEach(monitor => monitor.zoomToOverview());
    }
    cancelLeavingOverview() {
        this._monitors.forEach(monitor => monitor.cancelLeavingOverview());
    }
    hasMaximizedWindows() {
        for (let monitor of this._monitors) {
            if (monitor.hasMaximizedWindows())
                return true;
        }
        return false;
    }
    isEmpty() {
        for (let monitor of this._monitors) {
            if (!monitor.isEmpty())
                return false;
        }
        return true;
    }
    showWindowsOverlays(paced = false) {
        this._monitors.forEach(monitor => monitor.showWindowsOverlays(paced));
    }
    hideWindowsOverlays() {
        this._monitors.forEach(monitor => monitor.hideWindowsOverlays());
    }
    updateEmptyPlaceholders() {
        this._monitors.forEach(monitor => monitor._updateEmptyPlaceholder());
    }
    setPreviewInputEnabled(enabled) {
        this._monitors.forEach(monitor => monitor.setPreviewInputEnabled(enabled));
    }
    setLayoutFrozen(frozen) {
        for (const monitor of this._monitors)
            monitor.setLayoutFrozen(frozen);
    }
    positionWindows(flags) {
        for (const monitor of this._monitors)
            monitor.positionWindows(flags);
    }
    syncStacking(arg1) {
        this._monitors.forEach(monitor => monitor.syncStacking(arg1));
    }
    resetStackOrder() {
        this._monitors.forEach(monitor => monitor.resetStackOrder());
    }
};
Signals.addSignalMethods(Workspace.prototype);
