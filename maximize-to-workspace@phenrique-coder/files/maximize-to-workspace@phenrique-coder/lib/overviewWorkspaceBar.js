const Clutter = imports.gi.Clutter;
const GLib = imports.gi.GLib;
const Meta = imports.gi.Meta;
const St = imports.gi.St;
const DND = imports.ui.dnd;
const Main = imports.ui.main;
const Util = imports.misc.util;

const THUMB_HEIGHT = 76;
const MIN_THUMB_WIDTH = 112;
const MAX_THUMB_WIDTH = 156;
const DRAG_CLONE_MAX_SIZE = 240;

var OverviewWorkspaceBar = class OverviewWorkspaceBar {
    constructor(uuid, settingsManager, workspaceManager, gestureManager, translateFn) {
        this._uuid = uuid;
        this._settingsManager = settingsManager;
        this._workspaceManager = workspaceManager;
        this._gestureManager = gestureManager;
        this._ = translateFn || ((s) => s);

        this._bar = null;
        this._activeDropReset = null;
        this._dragRefreshTimerId = null;
        this._removeWorkspaceTimerId = null;
        this._overviewShowingId = null;
        this._overviewShownId = null;
        this._overviewHidingId = null;
        this._overviewHiddenId = null;
        this._nWorkspacesChangedId = null;
        this._activeWorkspaceChangedId = null;

        this._connectSignals();
    }

    _getWorkspaceManager() {
        return global.workspace_manager || global.screen;
    }

    _connectSignals() {
        if (Main.overview) {
            this._overviewShowingId = Main.overview.connect('showing', this._onOverviewShowing.bind(this));
            this._overviewShownId = Main.overview.connect('shown', this._onOverviewShown.bind(this));
            this._overviewHidingId = Main.overview.connect('hiding', this._onOverviewHiding.bind(this));
            this._overviewHiddenId = Main.overview.connect('hidden', this._onOverviewHiding.bind(this));
        }

        const wsManager = this._getWorkspaceManager();
        if (wsManager) {
            this._nWorkspacesChangedId = wsManager.connect('notify::n-workspaces', this._refreshIfVisible.bind(this));
            this._activeWorkspaceChangedId = wsManager.connect('active-workspace-changed', this._refreshIfVisible.bind(this));
        }
    }

    _onOverviewShowing() {
        if (!this._settingsManager || !this._settingsManager.showWorkspaceBarInOverview) {
            this._hideBar();
            return;
        }

        this._buildAndShowBar();
        this._enableOverviewWindowDragging();
    }

    _onOverviewShown() {
        if (!this._settingsManager || !this._settingsManager.showWorkspaceBarInOverview) {
            this._hideBar();
            return;
        }

        if (!this._bar) {
            this._buildAndShowBar();
        } else {
            Main.switcherGroup.set_child_above_sibling(this._bar, null);
            this._positionBar();
        }

        this._enableOverviewWindowDragging();
    }

    _onOverviewHiding() {
        this._hideBar();
    }

    _refreshIfVisible() {
        if (!this._bar || !this._bar.visible) {
            return;
        }

        if (!this._settingsManager || !this._settingsManager.showWorkspaceBarInOverview) {
            this._hideBar();
            return;
        }

        this._buildAndShowBar();
        this._enableOverviewWindowDragging();
    }

    _clearDropHighlight() {
        if (this._activeDropReset) {
            try {
                this._activeDropReset();
            } catch (e) {}
            this._activeDropReset = null;
        }
    }

    _setDropHighlight(resetFn) {
        if (this._activeDropReset && this._activeDropReset !== resetFn) {
            try {
                this._activeDropReset();
            } catch (e) {}
        }
        this._activeDropReset = resetFn;
    }

    _enableOverviewWindowDragging() {
        if (!Main.overview || !Main.overview.workspacesView) {
            return;
        }

        const workspaces = Main.overview.workspacesView._workspaces;
        if (!Array.isArray(workspaces)) {
            return;
        }

        for (let i = 0; i < workspaces.length; i++) {
            const wsWrapper = workspaces[i];
            const monitors = wsWrapper && wsWrapper._monitors;
            if (!Array.isArray(monitors)) {
                continue;
            }

            for (let m = 0; m < monitors.length; m++) {
                const monitorWs = monitors[m];
                const clones = monitorWs && monitorWs._windows;
                if (!Array.isArray(clones)) {
                    continue;
                }

                for (let w = 0; w < clones.length; w++) {
                    this._attachDraggableToClone(clones[w]);
                }
            }
        }
    }

    _attachDraggableToClone(clone) {
        if (!clone || clone._mtwDraggable || !clone.metaWindow || !clone.realWindow) {
            return;
        }

        clone._delegate = clone;

        if (!clone.getDragActor) {
            clone.getDragActor = () => {
                const actor = new Clutter.Clone({ source: clone.realWindow });
                const [w, h] = actor.get_size();
                if (w > 0 && h > 0) {
                    const scale = Math.min(1, DRAG_CLONE_MAX_SIZE / Math.max(w, h));
                    actor.set_size(Math.round(w * scale), Math.round(h * scale));
                }
                return actor;
            };
        }

        if (!clone.getDragActorSource) {
            clone.getDragActorSource = () => clone;
        }

        const draggable = DND.makeDraggable(clone, {
            restoreOnSuccess: false,
            dragActorMaxSize: DRAG_CLONE_MAX_SIZE,
            dragActorOpacity: 215
        });

        draggable.connect('drag-begin', () => {
            clone.opacity = 110;
            if (clone.overlay && typeof clone.overlay.hide === 'function') {
                clone.overlay.hide();
            }
        });

        const restoreClone = () => {
            this._clearDropHighlight();
            try {
                clone.opacity = 255;
            } catch (e) {}
        };

        draggable.connect('drag-end', restoreClone);
        draggable.connect('drag-cancelled', restoreClone);

        clone._mtwDraggable = draggable;
    }

    _moveWindowFromOverview(metaWindow, targetWorkspace) {
        if (!metaWindow || !targetWorkspace) {
            return false;
        }

        const sourceWorkspace = metaWindow.get_workspace();
        if (sourceWorkspace === targetWorkspace) {
            return false;
        }

        metaWindow.change_workspace(targetWorkspace);

        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (!this._settingsManager) {
                return GLib.SOURCE_REMOVE;
            }

            if (Main.overview && Main.overview.visible && Main.overview.workspacesView) {
                const workspaces = Main.overview.workspacesView._workspaces;
                if (Array.isArray(workspaces)) {
                    for (let i = 0; i < workspaces.length; i++) {
                        const wsWrapper = workspaces[i];
                        const monitors = wsWrapper && wsWrapper._monitors;
                        if (!Array.isArray(monitors)) {
                            continue;
                        }
                        for (let m = 0; m < monitors.length; m++) {
                            const monitorWs = monitors[m];
                            if (monitorWs && monitorWs.metaWorkspace !== targetWorkspace && typeof monitorWs._doRemoveWindow === 'function') {
                                monitorWs._doRemoveWindow(metaWindow);
                            }
                        }
                    }
                }
            }

            this._scheduleBarRefresh();
            return GLib.SOURCE_REMOVE;
        });

        return true;
    }

    _scheduleBarRefresh() {
        if (this._dragRefreshTimerId) {
            GLib.source_remove(this._dragRefreshTimerId);
            this._dragRefreshTimerId = null;
        }

        this._dragRefreshTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
            this._dragRefreshTimerId = null;
            this._refreshIfVisible();
            return GLib.SOURCE_REMOVE;
        });
    }

    _destroyBarActor() {
        this._clearDropHighlight();

        if (this._bar) {
            const parent = this._bar.get_parent();
            if (parent) {
                parent.remove_child(this._bar);
            }
            this._bar.destroy();
            this._bar = null;
        }
    }

    _hideBar() {
        this._destroyBarActor();
    }

    _canRemoveWorkspace(index, count) {
        if (count <= 1) {
            return false;
        }

        if (this._settingsManager && this._settingsManager.isDynamicWorkspacesEnabled() && index === count - 1) {
            return false;
        }

        return true;
    }

    _removeWorkspaceSafely(ws) {
        const wsManager = this._getWorkspaceManager();
        if (!ws || !wsManager || wsManager.n_workspaces <= 1) {
            return;
        }

        if (this._workspaceManager && !this._workspaceManager.isWorkspaceValid(ws)) {
            return;
        }

        const wsIndex = ws.index();
        if (!this._canRemoveWorkspace(wsIndex, wsManager.n_workspaces)) {
            return;
        }

        if (this._removeWorkspaceTimerId) {
            GLib.source_remove(this._removeWorkspaceTimerId);
            this._removeWorkspaceTimerId = null;
        }

        const isWayland = Boolean(this._workspaceManager && this._workspaceManager.isWaylandCompositor());
        const isActive = (ws === wsManager.get_active_workspace());

        if (isActive) {
            const fallbackWs = this._workspaceManager
                ? this._workspaceManager.getFallbackWorkspace(ws)
                : wsManager.get_workspace_by_index(wsIndex > 0 ? wsIndex - 1 : wsIndex + 1);
            if (!fallbackWs || fallbackWs === ws) {
                return;
            }
            fallbackWs.activate(global.get_current_time());
        }

        const delayMs = isActive ? (isWayland ? 150 : 50) : (isWayland ? 80 : 20);
        this._removeWorkspaceTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._removeWorkspaceTimerId = null;

            const currentWsManager = this._getWorkspaceManager();
            if (!currentWsManager || currentWsManager.n_workspaces <= 1) {
                return GLib.SOURCE_REMOVE;
            }

            if (this._workspaceManager && !this._workspaceManager.isWorkspaceValid(ws)) {
                return GLib.SOURCE_REMOVE;
            }

            if (ws === currentWsManager.get_active_workspace()) {
                return GLib.SOURCE_REMOVE;
            }

            const currentIndex = ws.index();
            if (!this._canRemoveWorkspace(currentIndex, currentWsManager.n_workspaces)) {
                return GLib.SOURCE_REMOVE;
            }

            try {
                if (this._workspaceManager) {
                    this._workspaceManager.untrackWorkspace(ws);
                }
                Main._removeWorkspace(ws);
            } catch (e) {
                global.logError(`${this._uuid}: Error removing workspace from overview: ${e}`);
            }

            return GLib.SOURCE_REMOVE;
        });
    }

    _createWorkspacePreview(ws, monitor, thumbWidth, thumbHeight) {
        const previewContainer = new Clutter.Actor({
            width: thumbWidth,
            height: thumbHeight,
            clip_to_allocation: true
        });

        const scaleX = thumbWidth / Math.max(1, monitor.width);
        const scaleY = thumbHeight / Math.max(1, monitor.height);

        const scene = new Clutter.Actor({
            scale_x: scaleX,
            scale_y: scaleY,
            x: -monitor.x * scaleX,
            y: -monitor.y * scaleY
        });

        try {
            const bg = Main.createFullScreenBackground();
            bg.set_position(0, 0);
            scene.add_child(bg);
        } catch (e) {
            // Fallback to solid backdrop if wallpaper creation fails
        }

        if (ws) {
            let windows = ws.list_windows();
            try {
                windows = global.display.sort_windows_by_stacking(windows);
            } catch (e) {
                // Keep default order if sorting unavailable
            }

            for (let i = 0; i < windows.length; i++) {
                const win = windows[i];
                if (!win || win.minimized) {
                    continue;
                }

                let winType;
                try {
                    winType = win.get_window_type();
                } catch (e) {
                    continue;
                }

                if (
                    winType === Meta.WindowType.DESKTOP ||
                    winType === Meta.WindowType.DOCK ||
                    winType === Meta.WindowType.OVERRIDE_OTHER
                ) {
                    continue;
                }

                let compositorActor = null;
                try {
                    compositorActor = win.get_compositor_private();
                } catch (e) {
                    continue;
                }

                if (!compositorActor) {
                    continue;
                }

                try {
                    const clone = new Clutter.Clone({
                        source: compositorActor,
                        x: compositorActor.x,
                        y: compositorActor.y
                    });
                    scene.add_child(clone);
                } catch (e) {
                    // Window actor may be disposing during workspace transition
                }
            }
        }

        previewContainer.add_child(scene);
        return previewContainer;
    }

    _buildAndShowBar() {
        this._destroyBarActor();

        const wsManager = this._getWorkspaceManager();
        const monitor = Main.layoutManager.primaryMonitor;
        if (!wsManager || !Main.switcherGroup || !monitor) {
            return;
        }

        const aspect = monitor.width / Math.max(1, monitor.height);
        const thumbHeight = THUMB_HEIGHT;
        const thumbWidth = Math.max(MIN_THUMB_WIDTH, Math.min(MAX_THUMB_WIDTH, Math.round(thumbHeight * aspect)));

        const bar = new St.BoxLayout({
            vertical: false,
            reactive: true,
            style:
                'background-color: rgba(20, 20, 24, 0.86); ' +
                'border: 1px solid rgba(255, 255, 255, 0.16); ' +
                'border-radius: 16px; ' +
                'padding: 8px 12px; ' +
                'spacing: 10px;'
        });

        const activeIndex = wsManager.get_active_workspace_index();
        const count = wsManager.n_workspaces;

        for (let i = 0; i < count; i++) {
            const ws = wsManager.get_workspace_by_index(i);
            const isActive = (i === activeIndex);
            let labelText = '';
            try {
                labelText = Main.getWorkspaceName(i);
            } catch (e) {
                labelText = `${i + 1}`;
            }

            if (!labelText || !labelText.trim()) {
                labelText = `${i + 1}`;
            }

            const card = new St.BoxLayout({
                vertical: true,
                reactive: true,
                style: i < count - 1
                    ? 'spacing: 5px; margin-right: 12px;'
                    : 'spacing: 5px; margin-right: 10px;'
            });

            const previewNormalStyle = isActive
                ? 'border: 2px solid rgba(110, 175, 255, 0.95); ' +
                  'border-radius: 8px; ' +
                  'background-color: rgba(12, 12, 16, 0.9);'
                : 'border: 1px solid rgba(255, 255, 255, 0.22); ' +
                  'border-radius: 8px; ' +
                  'background-color: rgba(12, 12, 16, 0.9);';
            const previewDropStyle =
                'border: 2px solid rgba(128, 216, 255, 1.0); ' +
                'border-radius: 8px; ' +
                'background-color: rgba(30, 80, 140, 0.55);';

            const previewStack = new St.Widget({
                reactive: true,
                width: thumbWidth,
                height: thumbHeight,
                style: previewNormalStyle
            });

            const resetPreviewStyle = () => {
                try {
                    previewStack.set_style(previewNormalStyle);
                } catch (e) {}
            };

            previewStack._delegate = {
                handleDragOver: (source) => {
                    if (!source || !source.metaWindow) {
                        return DND.DragMotionResult.CONTINUE;
                    }
                    if (source.metaWindow.get_workspace() === ws) {
                        return DND.DragMotionResult.NO_DROP;
                    }
                    this._setDropHighlight(resetPreviewStyle);
                    previewStack.set_style(previewDropStyle);
                    return DND.DragMotionResult.MOVE_DROP;
                },
                acceptDrop: (source) => {
                    this._clearDropHighlight();
                    if (!source || !source.metaWindow || !ws) {
                        return false;
                    }
                    return this._moveWindowFromOverview(source.metaWindow, ws);
                }
            };

            const previewActor = this._createWorkspacePreview(ws, monitor, thumbWidth, thumbHeight);
            previewActor.set_position(0, 0);
            previewStack.add_child(previewActor);

            const selectOverlay = new St.Button({
                reactive: true,
                can_focus: true,
                track_hover: true,
                width: thumbWidth,
                height: thumbHeight,
                style: 'background-color: transparent;'
            });
            selectOverlay.set_position(0, 0);

            selectOverlay.connect('button-press-event', (_actor, event) => {
                const btn = event.get_button();
                if (btn === 2 && this._canRemoveWorkspace(i, count)) {
                    this._removeWorkspaceSafely(ws);
                    return Clutter.EVENT_STOP;
                }
                if (btn === 3) {
                    if (ws) {
                        ws.activate(global.get_current_time());
                    }
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            });

            selectOverlay.connect('clicked', () => {
                if (ws) {
                    ws.activate(global.get_current_time());
                }
                if (Main.overview && Main.overview.visible) {
                    Main.overview.hide();
                }
            });

            previewStack.add_child(selectOverlay);

            if (this._canRemoveWorkspace(i, count)) {
                const closeNormalStyle =
                    'background-color: rgba(215, 66, 66, 0.80); ' +
                    'color: #ffffff; ' +
                    'font-weight: bold; ' +
                    'font-size: 11px; ' +
                    'border: 1px solid rgba(255, 170, 170, 0.45); ' +
                    'border-radius: 99px; ' +
                    'padding: 0px;';
                const closeHoverStyle =
                    'background-color: rgba(235, 76, 76, 0.96); ' +
                    'color: #ffffff; ' +
                    'font-weight: bold; ' +
                    'font-size: 11px; ' +
                    'border: 1px solid rgba(255, 200, 200, 0.70); ' +
                    'border-radius: 99px; ' +
                    'padding: 0px;';

                const closeBtn = new St.Button({
                    label: '×',
                    reactive: true,
                    can_focus: true,
                    track_hover: true,
                    width: 20,
                    height: 20,
                    style: closeNormalStyle
                });
                closeBtn.set_position(thumbWidth - 24, 4);

                closeBtn.connect('notify::hover', () => {
                    closeBtn.set_style(closeBtn.hover ? closeHoverStyle : closeNormalStyle);
                });

                closeBtn.connect('clicked', () => {
                    this._removeWorkspaceSafely(ws);
                });

                previewStack.add_child(closeBtn);
            }

            const titleLabel = new St.Label({
                text: labelText,
                style: isActive
                    ? 'color: #ffffff; font-size: 11px; font-weight: bold; text-align: center;'
                    : 'color: rgba(255, 255, 255, 0.78); font-size: 11px; text-align: center;'
            });

            card.add_child(previewStack);
            card.add_child(titleLabel);
            bar.add_child(card);
        }

        const actionsCol = new St.BoxLayout({
            vertical: true,
            style: 'spacing: 6px; padding-top: 8px;'
        });

        const addNormalStyle =
            'background-color: rgba(255, 255, 255, 0.12); ' +
            'color: #ffffff; ' +
            'font-weight: bold; ' +
            'font-size: 16px; ' +
            'border: 1px solid rgba(255, 255, 255, 0.20); ' +
            'border-radius: 8px; ' +
            'padding: 6px 14px;';
        const addDropStyle =
            'background-color: rgba(90, 180, 255, 0.35); ' +
            'color: #ffffff; ' +
            'font-weight: bold; ' +
            'font-size: 16px; ' +
            'border: 2px solid rgba(128, 216, 255, 1.0); ' +
            'border-radius: 8px; ' +
            'padding: 5px 13px;';

        const addBtn = new St.Button({
            label: '+',
            reactive: true,
            can_focus: true,
            track_hover: true,
            style: addNormalStyle
        });

        const resetAddStyle = () => {
            try {
                addBtn.set_style(addNormalStyle);
            } catch (e) {}
        };

        addBtn._delegate = {
            handleDragOver: (source) => {
                if (!source || !source.metaWindow) {
                    return DND.DragMotionResult.CONTINUE;
                }
                this._setDropHighlight(resetAddStyle);
                addBtn.set_style(addDropStyle);
                return DND.DragMotionResult.MOVE_DROP;
            },
            acceptDrop: (source) => {
                this._clearDropHighlight();
                if (!source || !source.metaWindow) {
                    return false;
                }
                Main._addWorkspace();
                const newWs = wsManager.get_workspace_by_index(wsManager.n_workspaces - 1);
                if (newWs) {
                    return this._moveWindowFromOverview(source.metaWindow, newWs);
                }
                return false;
            }
        };

        addBtn.connect('clicked', () => {
            Main._addWorkspace();
            const newWs = wsManager.get_workspace_by_index(wsManager.n_workspaces - 1);
            if (this._settingsManager && this._settingsManager.switchToNewWorkspaceOnAdd) {
                if (newWs) {
                    newWs.activate(global.get_current_time());
                }
                if (Main.overview && Main.overview.visible) {
                    Main.overview.hide();
                }
            } else {
                this._scheduleBarRefresh();
            }
        });

        actionsCol.add_child(addBtn);

        if (Main.expo) {
            const expoBtn = new St.Button({
                label: this._('All Workspaces'),
                reactive: true,
                can_focus: true,
                track_hover: true,
                style:
                    'background-color: rgba(90, 155, 255, 0.28); ' +
                    'color: #ffffff; ' +
                    'font-size: 11px; ' +
                    'border: 1px solid rgba(90, 155, 255, 0.45); ' +
                    'border-radius: 8px; ' +
                    'padding: 5px 10px;'
            });

            expoBtn.connect('clicked', () => {
                if (this._gestureManager) {
                    this._gestureManager.transitionView(Main.overview, Main.expo);
                } else if (Main.overview && Main.expo) {
                    Main.overview.hide();
                    Main.expo.show();
                }
            });

            actionsCol.add_child(expoBtn);
        }

        bar.add_child(actionsCol);

        const settingsCol = new St.BoxLayout({
            vertical: true,
            style: 'padding-top: 0px;'
        });

        const settingsNormalStyle =
            'background-color: rgba(255, 255, 255, 0.10); ' +
            'color: rgba(255, 255, 255, 0.85); ' +
            'border: 1px solid rgba(255, 255, 255, 0.18); ' +
            'border-radius: 99px; ' +
            'padding: 5px;';
        const settingsHoverStyle =
            'background-color: rgba(255, 255, 255, 0.22); ' +
            'color: #ffffff; ' +
            'border: 1px solid rgba(255, 255, 255, 0.35); ' +
            'border-radius: 99px; ' +
            'padding: 5px;';

        const settingsIcon = new St.Icon({
            icon_name: 'emblem-system-symbolic',
            icon_size: 14
        });

        const settingsBtn = new St.Button({
            child: settingsIcon,
            reactive: true,
            can_focus: true,
            track_hover: true,
            accessible_name: this._('Settings'),
            style: settingsNormalStyle
        });

        settingsBtn.connect('notify::hover', () => {
            settingsBtn.set_style(settingsBtn.hover ? settingsHoverStyle : settingsNormalStyle);
        });

        settingsBtn.connect('clicked', () => {
            if (Main.overview && Main.overview.visible) {
                Main.overview.hide();
            }
            Util.spawnCommandLine(`xlet-settings extension ${this._uuid}`);
        });

        settingsCol.add_child(settingsBtn);
        bar.add_child(settingsCol);

        Main.switcherGroup.add_child(bar);
        Main.switcherGroup.set_child_above_sibling(bar, null);

        this._bar = bar;
        this._positionBar();
    }

    _positionBar() {
        if (!this._bar) {
            return;
        }

        const primaryIndex = Main.layoutManager.primaryIndex;
        let area = null;
        try {
            area = Main.layoutManager.getWorkAreaForMonitor(primaryIndex);
        } catch (e) {
            area = Main.layoutManager.primaryMonitor;
        }

        if (!area) {
            return;
        }

        const [, natWidth] = this._bar.get_preferred_width(-1);
        const x = Math.round(area.x + (area.width - natWidth) / 2);
        const y = Math.round(area.y + 14);
        this._bar.set_position(x, y);
    }

    destroy() {
        if (this._dragRefreshTimerId) {
            GLib.source_remove(this._dragRefreshTimerId);
            this._dragRefreshTimerId = null;
        }

        if (this._removeWorkspaceTimerId) {
            GLib.source_remove(this._removeWorkspaceTimerId);
            this._removeWorkspaceTimerId = null;
        }

        this._destroyBarActor();

        if (Main.overview && this._overviewShowingId) {
            try {
                Main.overview.disconnect(this._overviewShowingId);
            } catch (e) {}
            this._overviewShowingId = null;
        }

        if (Main.overview && this._overviewShownId) {
            try {
                Main.overview.disconnect(this._overviewShownId);
            } catch (e) {}
            this._overviewShownId = null;
        }

        if (Main.overview && this._overviewHidingId) {
            try {
                Main.overview.disconnect(this._overviewHidingId);
            } catch (e) {}
            this._overviewHidingId = null;
        }

        if (Main.overview && this._overviewHiddenId) {
            try {
                Main.overview.disconnect(this._overviewHiddenId);
            } catch (e) {}
            this._overviewHiddenId = null;
        }

        const wsManager = this._getWorkspaceManager();
        if (wsManager && this._nWorkspacesChangedId) {
            try {
                wsManager.disconnect(this._nWorkspacesChangedId);
            } catch (e) {}
            this._nWorkspacesChangedId = null;
        }

        if (wsManager && this._activeWorkspaceChangedId) {
            try {
                wsManager.disconnect(this._activeWorkspaceChangedId);
            } catch (e) {}
            this._activeWorkspaceChangedId = null;
        }

        this._settingsManager = null;
        this._workspaceManager = null;
        this._gestureManager = null;
        this._ = null;
    }
};
