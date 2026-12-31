const Clutter = imports.gi.Clutter;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const St = imports.gi.St;
const Main = imports.ui.main;
const Panel = imports.ui.panel;
const PopupMenu = imports.ui.popupMenu;
const Tooltips = imports.ui.tooltips;
const Util = imports.misc.util;

const PANEL_SCROLL_COOLDOWN_US = 120000;
const PANEL_SMOOTH_SCROLL_THRESHOLD = 0.85;

var PanelIndicatorManager = class PanelIndicatorManager {
    constructor(uuid, extensionPath, settingsManager, workspaceManager, gestureManager, translateFn) {
        this._uuid = uuid;
        this._path = extensionPath;
        this._settingsManager = settingsManager;
        this._workspaceManager = workspaceManager;
        this._gestureManager = gestureManager;
        this._ = translateFn || ((s) => s);

        this._panel = null;
        this._panelDestroyId = null;
        this._container = null;
        this._workspacesBox = null;
        this._trayButton = null;
        this._trayTooltip = null;
        this._workspaceTooltips = [];
        this._menuManager = null;
        this._menu = null;
        this._menuOpenStateId = null;

        this._nWorkspacesChangedId = null;
        this._activeWorkspaceChangedId = null;
        this._removeWorkspaceTimerId = null;
        this._smoothScrollAccum = 0;
        this._lastScrollSwitchUs = 0;

        this._connectWorkspaceSignals();
        this._rebuild();
    }

    _getWorkspaceManager() {
        return global.workspace_manager || global.screen;
    }

    _connectWorkspaceSignals() {
        const wsManager = this._getWorkspaceManager();
        if (!wsManager) {
            return;
        }

        this._nWorkspacesChangedId = wsManager.connect(
            'notify::n-workspaces',
            this._onWorkspacesChanged.bind(this)
        );
        this._activeWorkspaceChangedId = wsManager.connect(
            'active-workspace-changed',
            this._onWorkspacesChanged.bind(this)
        );
    }

    onSettingsChanged() {
        this._rebuild();
    }

    _onWorkspacesChanged() {
        if (this._workspacesBox) {
            this._populateWorkspacesBox();
        }
        if (this._menu && this._menu.isOpen) {
            this._populateMenu();
        }
    }

    _getTargetPanel() {
        let panels = [];
        if (Main.panelManager) {
            try {
                const primaryIndex = Main.layoutManager ? Main.layoutManager.primaryIndex : 0;
                if (typeof Main.panelManager.getPanelsInMonitor === 'function') {
                    panels = Main.panelManager.getPanelsInMonitor(primaryIndex) || [];
                }
                if (panels.length === 0 && typeof Main.panelManager.getPanels === 'function') {
                    panels = Main.panelManager.getPanels() || [];
                }
            } catch (e) {
                panels = [];
            }
        }

        for (let i = 0; i < panels.length; i++) {
            const p = panels[i];
            if (p && p._rightBox && (p.panelPosition === Panel.PanelLoc.bottom || p.panelPosition === Panel.PanelLoc.top)) {
                return p;
            }
        }

        for (let i = 0; i < panels.length; i++) {
            if (panels[i] && panels[i]._rightBox) {
                return panels[i];
            }
        }

        if (Main.panel && Main.panel._rightBox) {
            return Main.panel;
        }

        return null;
    }

    _getPanelOrientation(panel) {
        if (!panel) {
            return St.Side.BOTTOM;
        }

        switch (panel.panelPosition) {
            case Panel.PanelLoc.top:
                return St.Side.TOP;
            case Panel.PanelLoc.left:
                return St.Side.LEFT;
            case Panel.PanelLoc.right:
                return St.Side.RIGHT;
            case Panel.PanelLoc.bottom:
            default:
                return St.Side.BOTTOM;
        }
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

    _getWorkspaceName(index) {
        let name = '';
        try {
            name = Main.getWorkspaceName(index);
        } catch (e) {
            name = '';
        }

        if (!name || !name.trim()) {
            return `${this._('Workspace')} ${index + 1}`;
        }

        return name.trim();
    }

    _destroyWorkspaceTooltips() {
        for (let i = 0; i < this._workspaceTooltips.length; i++) {
            try {
                this._workspaceTooltips[i].destroy();
            } catch (e) {}
        }
        this._workspaceTooltips = [];
    }

    _hideActiveTooltipsAndMenu() {
        if (this._menu && this._menu.isOpen) {
            try {
                this._menu.close(false);
            } catch (e) {}
        }

        if (this._trayTooltip) {
            try {
                this._trayTooltip.hide();
            } catch (e) {}
        }

        for (let i = 0; i < this._workspaceTooltips.length; i++) {
            try {
                this._workspaceTooltips[i].hide();
            } catch (e) {}
        }
    }

    _removeWorkspaceSafely(ws) {
        this._hideActiveTooltipsAndMenu();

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
                global.logError(`${this._uuid}: Error removing workspace from panel: ${e}`);
            }

            return GLib.SOURCE_REMOVE;
        });
    }

    _destroyUI() {
        if (this._menu && this._menuOpenStateId) {
            try {
                this._menu.disconnect(this._menuOpenStateId);
            } catch (e) {}
            this._menuOpenStateId = null;
        }

        if (this._menu) {
            try {
                this._menu.close(false);
            } catch (e) {}
            if (this._menuManager) {
                try {
                    this._menuManager.removeMenu(this._menu);
                } catch (e) {}
            }
            if (this._menu.actor) {
                const menuParent = this._menu.actor.get_parent();
                if (menuParent) {
                    menuParent.remove_child(this._menu.actor);
                }
            }
            try {
                this._menu.destroy();
            } catch (e) {}
            this._menu = null;
        }

        this._menuManager = null;

        if (this._trayTooltip) {
            try {
                this._trayTooltip.destroy();
            } catch (e) {}
            this._trayTooltip = null;
        }

        this._destroyWorkspaceTooltips();

        if (this._panel && this._panelDestroyId) {
            try {
                this._panel.actor.disconnect(this._panelDestroyId);
            } catch (e) {}
            this._panelDestroyId = null;
        }
        this._panel = null;

        if (this._container) {
            const parent = this._container.get_parent();
            if (parent) {
                parent.remove_child(this._container);
            }
            try {
                this._container.destroy();
            } catch (e) {}
            this._container = null;
        }

        this._workspacesBox = null;
        this._trayButton = null;
    }

    _rebuild() {
        this._destroyUI();

        if (!this._settingsManager) {
            return;
        }

        const showWorkspaces = Boolean(this._settingsManager.showWorkspacesInPanel);
        const showTrayIcon = Boolean(this._settingsManager.showTrayIcon);

        if (!showWorkspaces && !showTrayIcon) {
            return;
        }

        const panel = this._getTargetPanel();
        if (!panel || !panel._rightBox) {
            return;
        }

        this._panel = panel;
        const orientation = this._getPanelOrientation(panel);
        const isVertical = (orientation === St.Side.LEFT || orientation === St.Side.RIGHT);

        this._container = new St.BoxLayout({
            vertical: isVertical,
            reactive: true,
            style: isVertical ? 'spacing: 2px; padding: 2px 0px;' : 'spacing: 4px; padding: 0px 4px;'
        });

        if (showWorkspaces) {
            this._workspacesBox = new St.BoxLayout({
                vertical: isVertical,
                reactive: true,
                style: isVertical ? 'spacing: 2px;' : 'spacing: 3px;'
            });

            this._workspacesBox.connect('scroll-event', (_actor, event) => {
                return this._onWorkspacesScroll(event);
            });

            this._populateWorkspacesBox();
            this._container.add_child(this._workspacesBox);
        }

        if (showTrayIcon) {
            this._buildTrayButton(panel, orientation);
            if (this._trayButton) {
                this._container.add_child(this._trayButton);
            }
        }

        panel._rightBox.insert_child_at_index(this._container, 0);

        if (panel.actor) {
            this._panelDestroyId = panel.actor.connect('destroy', () => {
                this._panelDestroyId = null;
                this._panel = null;
                this._container = null;
                this._workspacesBox = null;
                this._trayButton = null;
            });
        }
    }

    _onWorkspacesScroll(event) {
        const wsManager = this._getWorkspaceManager();
        if (!wsManager || wsManager.n_workspaces <= 1) {
            return Clutter.EVENT_PROPAGATE;
        }

        const dir = event.get_scroll_direction();
        let step = 0;
        if (dir === Clutter.ScrollDirection.UP || dir === Clutter.ScrollDirection.LEFT) {
            step = -1;
            this._smoothScrollAccum = 0;
        } else if (dir === Clutter.ScrollDirection.DOWN || dir === Clutter.ScrollDirection.RIGHT) {
            step = 1;
            this._smoothScrollAccum = 0;
        } else if (dir === Clutter.ScrollDirection.SMOOTH) {
            const [dx, dy] = event.get_scroll_delta();
            const delta = Math.abs(dy) >= Math.abs(dx) ? dy : dx;
            if (Math.abs(delta) < 0.001) {
                return Clutter.EVENT_STOP;
            }
            this._smoothScrollAccum += delta;
            if (Math.abs(this._smoothScrollAccum) >= PANEL_SMOOTH_SCROLL_THRESHOLD) {
                step = this._smoothScrollAccum > 0 ? 1 : -1;
                this._smoothScrollAccum = 0;
            } else {
                return Clutter.EVENT_STOP;
            }
        } else {
            return Clutter.EVENT_PROPAGATE;
        }

        const nowUs = GLib.get_monotonic_time();
        if (nowUs - this._lastScrollSwitchUs < PANEL_SCROLL_COOLDOWN_US) {
            return Clutter.EVENT_STOP;
        }

        if (this._settingsManager && this._settingsManager.invertScrollDirection) {
            step = -step;
        }

        const count = wsManager.n_workspaces;
        const current = wsManager.get_active_workspace_index();
        let next = current + step;

        if (this._settingsManager && this._settingsManager.wrapAroundWorkspaceScroll) {
            next = ((next % count) + count) % count;
        } else {
            next = Math.max(0, Math.min(count - 1, next));
        }

        if (next !== current) {
            const targetWs = wsManager.get_workspace_by_index(next);
            if (targetWs) {
                this._lastScrollSwitchUs = nowUs;
                targetWs.activate(global.get_current_time());
            }
        }

        return Clutter.EVENT_STOP;
    }

    _populateWorkspacesBox() {
        if (!this._workspacesBox) {
            return;
        }

        this._destroyWorkspaceTooltips();
        this._workspacesBox.destroy_all_children();

        const wsManager = this._getWorkspaceManager();
        if (!wsManager) {
            return;
        }

        const activeIndex = wsManager.get_active_workspace_index();
        const count = wsManager.n_workspaces;

        const activeStyle =
            'background-color: rgba(110, 175, 255, 0.35); ' +
            'border: 1px solid rgba(110, 175, 255, 0.90); ' +
            'border-radius: 5px; ' +
            'padding: 1px 7px; ' +
            'margin: 2px 0px; ' +
            'font-weight: bold; ' +
            'font-size: 11px;';
        const inactiveStyle =
            'background-color: rgba(255, 255, 255, 0.08); ' +
            'border: 1px solid rgba(255, 255, 255, 0.16); ' +
            'border-radius: 5px; ' +
            'padding: 1px 7px; ' +
            'margin: 2px 0px; ' +
            'font-size: 11px;';
        const hoverStyle =
            'background-color: rgba(255, 255, 255, 0.20); ' +
            'border: 1px solid rgba(255, 255, 255, 0.35); ' +
            'border-radius: 5px; ' +
            'padding: 1px 7px; ' +
            'margin: 2px 0px; ' +
            'font-size: 11px;';

        for (let i = 0; i < count; i++) {
            const ws = wsManager.get_workspace_by_index(i);
            const isActive = (i === activeIndex);
            const wsName = this._getWorkspaceName(i);

            const btn = new St.Button({
                label: `${i + 1}`,
                reactive: true,
                can_focus: true,
                track_hover: true,
                y_align: Clutter.ActorAlign.CENTER,
                style: isActive ? activeStyle : inactiveStyle
            });

            if (!isActive) {
                btn.connect('notify::hover', () => {
                    btn.set_style(btn.hover ? hoverStyle : inactiveStyle);
                });
            }

            btn.connect('button-press-event', (_actor, event) => {
                if (event.get_button() === 2 && this._canRemoveWorkspace(i, count)) {
                    this._removeWorkspaceSafely(ws);
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            });

            btn.connect('clicked', () => {
                if (ws) {
                    ws.activate(global.get_current_time());
                }
            });

            const tooltip = new Tooltips.Tooltip(btn, wsName);
            this._workspaceTooltips.push(tooltip);

            this._workspacesBox.add_child(btn);
        }
    }

    _createTrayIcon(panel) {
        const panelHeight = (panel && panel.height) ? panel.height : 28;
        const iconSize = Math.max(16, Math.min(22, Math.round(panelHeight * 0.6)));

        const svgPath = `${this._path}/icon.svg`;
        const pngPath = `${this._path}/icon.png`;

        let iconFile = Gio.File.new_for_path(svgPath);
        if (!iconFile.query_exists(null)) {
            iconFile = Gio.File.new_for_path(pngPath);
        }

        if (iconFile.query_exists(null)) {
            const gicon = Gio.FileIcon.new(iconFile);
            return new St.Icon({
                gicon: gicon,
                icon_size: iconSize,
                style_class: 'applet-icon'
            });
        }

        return new St.Icon({
            icon_name: 'view-grid-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            icon_size: iconSize,
            style_class: 'system-status-icon'
        });
    }

    _buildTrayButton(panel, orientation) {
        const icon = this._createTrayIcon(panel);

        this._trayButton = new St.Button({
            child: icon,
            style_class: 'applet-box',
            reactive: true,
            can_focus: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER
        });

        this._trayTooltip = new Tooltips.Tooltip(
            this._trayButton,
            this._('Maximize to Workspace')
        );

        this._menuManager = new PopupMenu.PopupMenuManager({ actor: this._trayButton });
        this._menu = new PopupMenu.PopupMenu(this._trayButton, orientation);
        Main.uiGroup.add_actor(this._menu.actor);
        this._menu.actor.hide();
        this._menuManager.addMenu(this._menu);

        this._menuOpenStateId = this._menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen) {
                this._populateMenu();
            }
        });

        this._trayButton.connect('button-press-event', (_actor, event) => {
            const btn = event.get_button();
            if (btn === 1 || btn === 3) {
                if (this._trayTooltip) {
                    this._trayTooltip.hide();
                }
                this._menu.toggle();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._populateMenu();
    }

    _populateMenu() {
        if (!this._menu) {
            return;
        }

        this._menu.removeAll();

        const wsManager = this._getWorkspaceManager();
        if (wsManager) {
            const activeIndex = wsManager.get_active_workspace_index();
            const count = wsManager.n_workspaces;

            for (let i = 0; i < count; i++) {
                const ws = wsManager.get_workspace_by_index(i);
                const wsName = this._getWorkspaceName(i);
                const item = new PopupMenu.PopupMenuItem(wsName);
                item.setShowDot(i === activeIndex);
                item.connect('activate', () => {
                    if (ws) {
                        ws.activate(global.get_current_time());
                    }
                });
                this._menu.addMenuItem(item);
            }

            const addWsItem = new PopupMenu.PopupIconMenuItem(
                this._('Add Workspace'),
                'list-add-symbolic',
                St.IconType.SYMBOLIC
            );
            addWsItem.connect('activate', () => {
                Main._addWorkspace();
                if (this._settingsManager && this._settingsManager.switchToNewWorkspaceOnAdd) {
                    const newWs = wsManager.get_workspace_by_index(wsManager.n_workspaces - 1);
                    if (newWs) {
                        newWs.activate(global.get_current_time());
                    }
                }
            });
            this._menu.addMenuItem(addWsItem);

            this._menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        }

        if (Main.overview) {
            const overviewItem = new PopupMenu.PopupIconMenuItem(
                this._('Window Overview'),
                'view-grid-symbolic',
                St.IconType.SYMBOLIC
            );
            overviewItem.connect('activate', () => {
                if (Main.overview.visible) {
                    Main.overview.hide();
                } else {
                    Main.overview.show();
                }
            });
            this._menu.addMenuItem(overviewItem);
        }

        if (Main.expo) {
            const expoItem = new PopupMenu.PopupIconMenuItem(
                this._('All Workspaces'),
                'view-app-grid-symbolic',
                St.IconType.SYMBOLIC
            );
            expoItem.connect('activate', () => {
                if (Main.expo.visible) {
                    Main.expo.hide();
                } else {
                    Main.expo.show();
                }
            });
            this._menu.addMenuItem(expoItem);
        }

        this._menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const settingsItem = new PopupMenu.PopupIconMenuItem(
            this._('Settings'),
            'emblem-system-symbolic',
            St.IconType.SYMBOLIC
        );
        settingsItem.connect('activate', () => {
            Util.spawnCommandLine(`xlet-settings extension ${this._uuid}`);
        });
        this._menu.addMenuItem(settingsItem);
    }

    destroy() {
        if (this._removeWorkspaceTimerId) {
            GLib.source_remove(this._removeWorkspaceTimerId);
            this._removeWorkspaceTimerId = null;
        }

        this._destroyUI();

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
