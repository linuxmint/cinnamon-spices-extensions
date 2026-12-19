const Clutter = imports.gi.Clutter;
const Meta = imports.gi.Meta;
const St = imports.gi.St;
const Main = imports.ui.main;

const THUMB_HEIGHT = 76;
const MIN_THUMB_WIDTH = 112;
const MAX_THUMB_WIDTH = 156;

var OverviewWorkspaceBar = class OverviewWorkspaceBar {
    constructor(uuid, settingsManager, workspaceManager, gestureManager, translateFn) {
        this._uuid = uuid;
        this._settingsManager = settingsManager;
        this._workspaceManager = workspaceManager;
        this._gestureManager = gestureManager;
        this._ = translateFn || ((s) => s);

        this._bar = null;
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
    }

    _destroyBarActor() {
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

                const winType = win.get_window_type();
                if (
                    winType === Meta.WindowType.DESKTOP ||
                    winType === Meta.WindowType.DOCK ||
                    winType === Meta.WindowType.OVERRIDE_OTHER
                ) {
                    continue;
                }

                const compositorActor = win.get_compositor_private();
                if (!compositorActor) {
                    continue;
                }

                const clone = new Clutter.Clone({
                    source: compositorActor,
                    x: compositorActor.x,
                    y: compositorActor.y
                });
                scene.add_child(clone);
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

            const previewStack = new St.Widget({
                reactive: true,
                width: thumbWidth,
                height: thumbHeight,
                style: isActive
                    ? 'border: 2px solid rgba(110, 175, 255, 0.95); ' +
                      'border-radius: 8px; ' +
                      'background-color: rgba(12, 12, 16, 0.9);'
                    : 'border: 1px solid rgba(255, 255, 255, 0.22); ' +
                      'border-radius: 8px; ' +
                      'background-color: rgba(12, 12, 16, 0.9);'
            });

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
                    if (ws && wsManager.n_workspaces > 1) {
                        Main._removeWorkspace(ws);
                    }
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

        const addBtn = new St.Button({
            label: '+',
            reactive: true,
            can_focus: true,
            track_hover: true,
            style:
                'background-color: rgba(255, 255, 255, 0.12); ' +
                'color: #ffffff; ' +
                'font-weight: bold; ' +
                'font-size: 16px; ' +
                'border: 1px solid rgba(255, 255, 255, 0.20); ' +
                'border-radius: 8px; ' +
                'padding: 6px 14px;'
        });

        addBtn.connect('clicked', () => {
            Main._addWorkspace();
            const newWs = wsManager.get_workspace_by_index(wsManager.n_workspaces - 1);
            if (newWs) {
                newWs.activate(global.get_current_time());
            }
            if (Main.overview && Main.overview.visible) {
                Main.overview.hide();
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
