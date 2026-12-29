"use strict";
// Optional Applications launcher that stays inside the Modern Overview
// extension package while using Cinnamon's native Applet base class for panel
// edit-mode drag/drop. The launcher is not registered as a second Spice.
const Main = imports.ui.main;
const Settings = imports.ui.settings;
const Applet = imports.ui.applet;
const AppletManager = imports.ui.appletManager;
const PopupMenu = imports.ui.popupMenu;
const St = imports.gi.St;
const Gtk = imports.gi.Gtk;
const GLib = imports.gi.GLib;
const Util = imports.misc.util;
const Mainloop = imports.mainloop;
const ShellGlobal = global;
// The test-spice script of Cinnamon Spices installs a copy under
// "devtest-" + UUID; its settings are only found under that name.
const UUID = ((uuid = imports.ui.extension?.getCurrentExtension?.()?.uuid) => uuid?.endsWith('modern-overview@mykesarria') ? uuid : 'modern-overview@mykesarria')();
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const SETTING_KEY = 'show-panel-apps-launcher';
const CUSTOM_ICON_KEY = 'panel-launcher-custom-icon';
const ICON_KEY = 'panel-launcher-icon';
const ICON_SIZE_KEY = 'panel-launcher-icon-size';
const PANEL_ID_KEY = 'panel-launcher-panel-id';
const ZONE_KEY = 'panel-launcher-zone';
const ORDER_KEY = 'panel-launcher-order';
const DEFAULT_ZONE = 'left';
const VALID_ZONES = ['left', 'center', 'right'];
const DEFAULT_ICON = 'view-app-grid-symbolic';
const MIN_CUSTOM_ICON_SIZE = 16;
const MAX_CUSTOM_ICON_SIZE = 96;
const Lifecycle = Extension.lifecycle;
const _ = Extension.constants.translate;
function _normalizeZone(value) {
    const zone = String(value || '');
    return VALID_ZONES.indexOf(zone) >= 0 ? zone : DEFAULT_ZONE;
}
function _panelOrientation(panel) {
    switch (Number(panel.panelPosition)) {
        case 0: return St.Side.TOP;
        case 2: return St.Side.LEFT;
        case 3: return St.Side.RIGHT;
        case 1:
        default:
            return St.Side.BOTTOM;
    }
}
function _panelZoneHeight(panel) {
    // Cinnamon 6.6 exposes this as height. In 6.8 that getter warns
    // and delegates to heightForZones, which also works for vertical panels.
    return Number(panel.heightForZones ?? panel.height ?? 0);
}
function _zoneActor(panel, zone) {
    if (zone === 'center')
        return panel._centerBox || null;
    if (zone === 'right')
        return panel._rightBox || null;
    return panel._leftBox || null;
}
function _clampIconSize(value) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return 32;
    return Math.max(MIN_CUSTOM_ICON_SIZE, Math.min(MAX_CUSTOM_ICON_SIZE, Math.round(value)));
}
var IntegratedAppsLauncher = class IntegratedAppsLauncher extends Applet.IconApplet {
    constructor(owner, orientation, panelHeight) {
        // instance_id=0 avoids pretending to be an AppletManager-managed Spice.
        // Cinnamon's deferred _getPanelInfo() call is deliberately overridden
        // below because there is no enabled-applets definition for this actor.
        super(orientation, panelHeight, 0);
        this._disposed = false;
        this._customIconSize = null;
        this._configureMenuItem = null;
        this._owner = owner;
        this._uuid = UUID;
        this._meta = { name: 'Modern Overview', path: '' };
        this.setAllowedLayout(Applet.AllowedLayout.BOTH);
    }
    _getPanelInfo(_instanceId) {
        // Intentionally unmanaged by AppletManager. Panel/zone/order are owned
        // by PanelLauncherController and persisted in extension settings.
    }
    finalizeContextMenu() {
        // Presence/removal is owned by Modern Overview settings, so we do not
        // expose Cinnamon's standard Remove/About items for this unmanaged
        // integrated actor. A single native menu item opens the extension's
        // settings directly.
        if (this._configureMenuItem || this._disposed)
            return;
        const item = new PopupMenu.PopupIconMenuItem(_('Configure...'), 'xsi-preferences', St.IconType.SYMBOLIC);
        item.connect('activate', () => this._owner?.openSettings());
        this._applet_context_menu.addMenuItem(item);
        this._configureMenuItem = item;
    }
    on_applet_clicked() {
        this._owner?.activate();
    }
    _onDragEnd(_draggable, _time, success) {
        super._onDragEnd();
        this._owner?.commitNativeDrop(this, success === true);
    }
    _onDragCancelled() {
        super._onDragCancelled();
        this._owner?.cancelNativeDrop(this);
    }
    prepareAppearance(customIcon, iconValue, iconSize) {
        this._customIconSize = customIcon ? _clampIconSize(iconSize) : null;
        this._applyIcon(customIcon ? iconValue : DEFAULT_ICON);
        this.set_applet_tooltip(_('Applications'));
        this.finalizeContextMenu();
    }
    _setStyle() {
        const icon = this._applet_icon;
        if (!icon)
            return;
        const iconType = icon.get_icon_type();
        let size = this.getPanelIconSize(iconType);
        if (this._customIconSize !== null) {
            const panelHeight = this.panel ? _panelZoneHeight(this.panel) : 0;
            const maxSize = Number.isFinite(panelHeight) && panelHeight > 0 ? panelHeight : this._customIconSize;
            size = Math.min(this._customIconSize, maxSize);
        }
        icon.set_icon_size(Math.max(1, Math.floor(size)));
        icon.set_style_class_name(iconType === St.IconType.FULLCOLOR ? 'applet-icon' : 'system-status-icon');
    }
    on_panel_icon_size_changed() {
        // Cinnamon's base Applet first applies the zone icon size. Reassert the
        // optional custom size afterwards, matching menu@cinnamon.org behavior.
        this._setStyle();
    }
    _applyIcon(value) {
        const icon = String(value || '').trim();
        try {
            if (icon && GLib.path_is_absolute(icon) && GLib.file_test(icon, GLib.FileTest.EXISTS)) {
                if (icon.indexOf('-symbolic') >= 0)
                    this.set_applet_icon_symbolic_path(icon);
                else
                    this.set_applet_icon_path(icon);
                return;
            }
            if (icon) {
                const theme = Gtk.IconTheme.get_default();
                if (!theme || theme.lookup_icon(icon, 24, 0)) {
                    if (icon.indexOf('-symbolic') >= 0)
                        this.set_applet_icon_symbolic_name(icon);
                    else
                        this.set_applet_icon_name(icon);
                    return;
                }
            }
        }
        catch (error) {
            ShellGlobal.logWarning('Modern Overview: could not load panel launcher icon: ' + String(error));
        }
        this.set_applet_icon_symbolic_name(DEFAULT_ICON);
    }
    releaseAfterActorDestroyed() {
        if (this._disposed)
            return;
        this._disposed = true;
        this._owner = null;
        try {
            if (this._panelEditModeChangedId)
                ShellGlobal.settings.disconnect(this._panelEditModeChangedId);
        }
        catch (_error) { }
        this._panelEditModeChangedId = 0;
        this._configureMenuItem = null;
        // Native menu destruction must release its manager before the actor dies.
        const menu = this._applet_context_menu;
        try {
            menu?.close(false);
        }
        catch (_error) { }
        if (menu && Main.popup_rendering_actor === menu.actor)
            Main.popup_rendering_actor = null;
        Lifecycle.destroy(menu);
        try {
            this._applet_tooltip?.destroy?.();
        }
        catch (_error) { }
        this.panel = null;
        this._panelLocation = null;
    }
    dispose() {
        if (this._disposed)
            return;
        this.releaseAfterActorDestroyed();
        try {
            const parent = this.actor.get_parent();
            if (parent)
                parent.remove_actor(this.actor);
        }
        catch (_error) { }
        Lifecycle.destroy(this.actor);
    }
};
var PanelLauncherController = class PanelLauncherController {
    constructor(_syncBackdrop) {
        this._syncBackdrop = _syncBackdrop;
        this._settings = null;
        this._changedId = 0;
        this._debugChangedId = 0;
        this._appearanceChangedIds = [];
        this._launcher = null;
        this._enabled = false;
        this._shellSignalIds = [];
        this._layoutSignalId = 0;
        this._panelSignalIds = [];
        this._panelForSignals = null;
        this._reconcileId = 0;
        this._orderCaptureId = 0;
        this._suppressActorDestroy = false;
        this._savingPosition = false;
        this._saveFailed = false;
        this._waitingForApplets = false;
    }
    enable() {
        if (this._enabled)
            return;
        const settings = new Settings.ExtensionSettings(this, UUID);
        if (settings.isReady === false) {
            try {
                settings.finalize();
            }
            catch (_error) { }
            throw new Error('Modern Overview: settings schema is not ready');
        }
        this._settings = settings;
        const syncDebug = () => Extension.constants.setDebugEnabled(settings.getValue('debug-logging') === true);
        const syncOverview = () => {
            Extension.constants.configure(settings);
            Extension.windowClone.syncPrivacy();
            Extension.appUsage.syncAppUsage();
            Extension.theme.refresh();
            this._syncBackdrop?.();
        };
        syncOverview();
        syncDebug();
        this._debugChangedId = settings.connect('changed::debug-logging', syncDebug);
        this._changedId = settings.connect('changed::' + SETTING_KEY, () => this._sync());
        this._appearanceChangedIds = [CUSTOM_ICON_KEY, ICON_KEY, ICON_SIZE_KEY].map(key => settings.connect('changed::' + key, () => this._refreshAppearance()));
        this._appearanceChangedIds.push(...[PANEL_ID_KEY, ZONE_KEY, ORDER_KEY].map(key => settings.connect('changed::' + key, () => {
            if (this._savingPosition)
                return;
            // An imported position owns the next move, not an older order capture.
            if (this._orderCaptureId)
                Lifecycle.removeSource(this._orderCaptureId);
            this._orderCaptureId = 0;
            this._scheduleReconcile();
        })));
        this._appearanceChangedIds.push(...['overview-animations', 'overview-opening-time',
            'overview-closing-time', 'overview-empty-opening-time', 'overview-empty-closing-time', 'overview-opening-delay', 'overview-privacy', 'overview-blur-level', 'overview-lightweight', 'overview-live-previews', 'search-files', 'search-web', 'search-engine', 'search-app-usage'].map(key => settings.connect('changed::' + key, syncOverview)));
        this._enabled = true;
        this._sync();
    }
    disable() {
        if (!this._enabled && !this._settings)
            return;
        this._stopRuntimeWatching();
        this._destroyLauncher();
        if (this._settings && this._changedId) {
            Lifecycle.disconnect(this._settings, this._changedId);
        }
        this._changedId = 0;
        if (this._settings && this._debugChangedId)
            Lifecycle.disconnect(this._settings, this._debugChangedId);
        this._debugChangedId = 0;
        Extension.constants.setDebugEnabled(false);
        if (this._settings) {
            for (const id of this._appearanceChangedIds) {
                Lifecycle.disconnect(this._settings, id);
            }
        }
        this._appearanceChangedIds = [];
        if (this._settings) {
            try {
                this._settings.finalize();
            }
            catch (_error) { }
        }
        this._settings = null;
        this._enabled = false;
        this._waitingForApplets = false;
    }
    activate() {
        const overview = Main.overview;
        const direct = overview.toggleAppsLauncher;
        if (typeof direct === 'function') {
            direct.call(overview);
            return;
        }
        // Defensive fallback for a partial enable/reload. Under normal Modern
        // Overview lifecycle the integrated actor is removed before the bridge.
        if (overview.visible && overview.isAppGridVisible && typeof overview.hide === 'function')
            overview.hide();
        else if (typeof overview.showAppGrid === 'function')
            overview.showAppGrid();
    }
    openSettings() {
        Util.spawn(['xlet-settings', 'extension', UUID]);
    }
    commitNativeDrop(launcher, success) {
        if (!success || launcher !== this._launcher) {
            this._clearNativeDropState(launcher);
            return;
        }
        const panelId = Number(launcher._newPanelId);
        const zone = _normalizeZone(launcher._zoneString || launcher.locationLabel);
        const rawOrder = Number(launcher._newOrder);
        const panel = this._findPanel(panelId);
        const box = panel ? _zoneActor(panel, zone) : null;
        if (!panel || !box || !Number.isFinite(rawOrder)) {
            this._clearNativeDropState(launcher);
            this._scheduleReconcile();
            return;
        }
        const order = this._placeLauncher(launcher, panel, zone, Math.max(0, Math.floor(rawOrder)));
        this._savePosition(panelId, zone, order);
        this._clearNativeDropState(launcher);
        this._scheduleReconcile();
    }
    cancelNativeDrop(launcher) {
        this._clearNativeDropState(launcher);
        this._scheduleReconcile();
    }
    _sync() {
        if (!this._settings)
            return;
        const wanted = this._settings.getValue(SETTING_KEY) === true;
        if (!wanted) {
            this._stopRuntimeWatching();
            this._destroyLauncher();
            return;
        }
        this._startRuntimeWatching();
        this._ensureLauncher();
    }
    _startRuntimeWatching() {
        if (this._shellSignalIds.length || this._layoutSignalId)
            return;
        this._shellSignalIds.push(ShellGlobal.settings.connect('changed::panels-enabled', () => this._scheduleReconcile()), ShellGlobal.settings.connect('changed::enabled-applets', () => this._scheduleOrderCapture()));
        try {
            this._layoutSignalId = Main.layoutManager.connect('monitors-changed', () => this._scheduleReconcile());
        }
        catch (_error) {
            this._layoutSignalId = 0;
        }
    }
    _stopRuntimeWatching() {
        if (this._reconcileId) {
            Lifecycle.removeSource(this._reconcileId);
            this._reconcileId = 0;
        }
        if (this._orderCaptureId) {
            Lifecycle.removeSource(this._orderCaptureId);
            this._orderCaptureId = 0;
        }
        for (const id of this._shellSignalIds) {
            Lifecycle.disconnect(ShellGlobal.settings, id);
        }
        this._shellSignalIds = [];
        if (this._layoutSignalId) {
            Lifecycle.disconnect(Main.layoutManager, this._layoutSignalId);
            this._layoutSignalId = 0;
        }
        this._disconnectPanelSignals();
    }
    _scheduleReconcile() {
        if (!this._settings || this._settings.getValue(SETTING_KEY) !== true || this._reconcileId)
            return;
        this._reconcileId = Mainloop.idle_add(() => {
            this._reconcileId = 0;
            if (this._settings?.getValue(SETTING_KEY) === true)
                this._ensureLauncher();
            return false;
        });
    }
    _scheduleOrderCapture() {
        if (!this._settings || this._settings.getValue(SETTING_KEY) !== true || this._orderCaptureId || this._reconcileId)
            return;
        this._orderCaptureId = Mainloop.idle_add(() => {
            this._orderCaptureId = 0;
            if (this._settings?.getValue(SETTING_KEY) === true)
                this._captureCurrentOrder();
            return false;
        });
    }
    _ensureLauncher() {
        if (!this._settings)
            return;
        if (!AppletManager.appletsLoaded) {
            if (!this._waitingForApplets) {
                this._waitingForApplets = true;
                const settings = this._settings;
                // AppletManager marks startup complete in a later promise reaction.
                const resume = () => {
                    if (this._settings === settings)
                        this._scheduleReconcile();
                };
                Promise.all(AppletManager.promises).then(resume, resume);
            }
            return;
        }
        this._waitingForApplets = false;
        let preferredPanelId = this._storedPanelId();
        let zone = _normalizeZone(this._settings.getValue(ZONE_KEY));
        let order = this._storedOrder();
        let initialized = preferredPanelId > 0 && order >= 0;
        if (!initialized) {
            preferredPanelId = this._defaultPanelId();
            zone = DEFAULT_ZONE;
            const defaultPanel = this._findPanel(preferredPanelId) || this._firstLivePanel();
            order = defaultPanel ? this._countApplets(_zoneActor(defaultPanel, zone)) : 0;
            if (defaultPanel)
                preferredPanelId = Number(defaultPanel.panelId);
            this._savePosition(preferredPanelId, zone, order);
            initialized = true;
        }
        // If a saved panel is temporarily unavailable (hot-unplug/rebuild),
        // attach to a live fallback without overwriting the user's preferred
        // panel id. When it returns, reconciliation moves the launcher back.
        const preferredPanel = this._findPanel(preferredPanelId);
        const panel = preferredPanel || this._firstLivePanel();
        if (!panel)
            return;
        const runtimeZone = zone;
        const box = _zoneActor(panel, runtimeZone);
        if (!box)
            return;
        if (!this._launcher || this._launcher.actor.is_finalized()) {
            this._destroyLauncher();
            const launcher = new IntegratedAppsLauncher(this, _panelOrientation(panel), _panelZoneHeight(panel));
            this._launcher = launcher;
            launcher.actor.connect('destroy', () => {
                if (this._suppressActorDestroy || launcher !== this._launcher)
                    return;
                launcher.releaseAfterActorDestroyed();
                this._launcher = null;
                this._disconnectPanelSignals();
                this._scheduleReconcile();
            });
        }
        const launcher = this._launcher;
        const runtimeOrder = this._placeLauncher(launcher, panel, runtimeZone, order);
        if (preferredPanel && (runtimeOrder !== order || launcher._order !== runtimeOrder))
            this._savePosition(preferredPanelId, runtimeZone, runtimeOrder);
        this._bindPanelSignals(panel);
        this._prepareLauncherAppearance(launcher);
        this._captureCurrentOrder();
    }
    _refreshAppearance() {
        if (!this._launcher || !this._settings || this._settings.getValue(SETTING_KEY) !== true)
            return;
        this._prepareLauncherAppearance(this._launcher);
    }
    _prepareLauncherAppearance(launcher) {
        if (!this._settings)
            return;
        const custom = this._settings.getValue(CUSTOM_ICON_KEY) === true;
        const savedIcon = this._settings.getValue(ICON_KEY);
        const iconValue = typeof savedIcon === 'string' && savedIcon.trim() ? savedIcon : DEFAULT_ICON;
        const iconSize = this._settings.getValue(ICON_SIZE_KEY);
        launcher.prepareAppearance(custom, iconValue, iconSize);
    }
    _placeLauncher(launcher, panel, zone, order) {
        const box = _zoneActor(panel, zone);
        if (!box)
            return 0;
        const actor = launcher.actor;
        const peers = box.get_children().filter(child => child !== actor && child._delegate instanceof Applet.Applet);
        const clamped = Math.max(0, Math.min(Math.floor(order), peers.length));
        const before = peers[clamped] || null;
        const currentParent = actor.get_parent();
        if (currentParent && currentParent !== box)
            currentParent.remove_actor(actor);
        if (actor.get_parent() !== box) {
            if (before)
                box.insert_child_below(actor, before);
            else
                box.add_actor(actor);
        }
        else if (before) {
            box.set_child_below_sibling(actor, before);
        }
        else {
            box.set_child_above_sibling(actor, null);
        }
        launcher.panel = panel;
        launcher._panelLocation = box;
        launcher.locationLabel = zone;
        launcher._order = clamped;
        launcher.setOrientation(_panelOrientation(panel));
        return clamped;
    }
    _captureCurrentOrder() {
        const launcher = this._launcher;
        if (!launcher || !this._settings || !launcher.panel || !launcher._panelLocation)
            return;
        const parent = launcher.actor.get_parent();
        if (parent !== launcher._panelLocation)
            return;
        const children = parent.get_children();
        let order = 0;
        let found = false;
        for (const child of children) {
            if (!(child._delegate instanceof Applet.Applet))
                continue;
            if (child === launcher.actor) {
                found = true;
                break;
            }
            order++;
        }
        if (!found)
            return;
        launcher._order = order;
        launcher._newOrder = null;
        const currentPanelId = Number(launcher.panel.panelId);
        const storedPanelId = this._storedPanelId();
        // A fallback panel used during hot-unplug is intentionally temporary.
        // Persist order only when the actor is on the preferred panel.
        if (currentPanelId === storedPanelId)
            this._savePosition(storedPanelId, _normalizeZone(launcher.locationLabel), order);
    }
    _bindPanelSignals(panel) {
        if (this._panelForSignals === panel)
            return;
        this._disconnectPanelSignals();
        this._panelForSignals = panel;
        try {
            this._panelSignalIds.push(panel.connect('size-changed', () => {
                const launcher = this._launcher;
                if (launcher && launcher.panel === panel)
                    launcher.on_panel_height_changed_internal();
            }));
            this._panelSignalIds.push(panel.connect('icon-size-changed', () => {
                const launcher = this._launcher;
                if (launcher && launcher.panel === panel)
                    launcher.on_panel_icon_size_changed_internal();
            }));
        }
        catch (_error) {
            this._disconnectPanelSignals();
        }
    }
    _disconnectPanelSignals() {
        if (this._panelForSignals) {
            for (const id of this._panelSignalIds) {
                Lifecycle.disconnect(this._panelForSignals, id);
            }
        }
        this._panelSignalIds = [];
        this._panelForSignals = null;
    }
    _destroyLauncher() {
        const launcher = this._launcher;
        if (!launcher)
            return;
        this._launcher = null;
        this._disconnectPanelSignals();
        this._suppressActorDestroy = true;
        try {
            launcher.dispose();
        }
        finally {
            this._suppressActorDestroy = false;
        }
    }
    _clearNativeDropState(launcher) {
        launcher._newOrder = null;
        launcher._newPanelId = null;
        launcher._newPanelLocation = null;
        launcher._zoneString = null;
    }
    _storedPanelId() {
        const raw = Number(this._settings?.getValue(PANEL_ID_KEY));
        return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
    }
    _storedOrder() {
        const raw = Number(this._settings?.getValue(ORDER_KEY));
        return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : -1;
    }
    _savePosition(panelId, zone, order) {
        if (!this._settings)
            return;
        const safePanel = Number.isFinite(panelId) && panelId > 0 ? Math.floor(panelId) : 1;
        const safeOrder = Number.isFinite(order) && order >= 0 ? Math.floor(order) : 0;
        // Cinnamon 6.6 writes the file at once and throws when it cannot (full
        // disk, read-only folder), after keeping the value for this session. The
        // shortcut then works without a saved position; it must not stop enable().
        const save = (key, value) => {
            try {
                this._settings?.setValue?.(key, value);
            }
            catch (error) {
                if (!this._saveFailed)
                    ShellGlobal.logWarning('Modern Overview: the position of the panel shortcut was not saved: ' + String(error));
                this._saveFailed = true;
            }
        };
        this._savingPosition = true;
        try {
            if (this._storedPanelId() !== safePanel)
                save(PANEL_ID_KEY, safePanel);
            if (_normalizeZone(this._settings.getValue(ZONE_KEY)) !== zone)
                save(ZONE_KEY, zone);
            if (this._storedOrder() !== safeOrder)
                save(ORDER_KEY, safeOrder);
        }
        finally {
            this._savingPosition = false;
        }
    }
    _findPanel(panelId) {
        if (!Number.isFinite(panelId) || panelId <= 0)
            return null;
        const panels = Array.isArray(Main.panelManager?.panels) ? Main.panelManager.panels : [];
        for (const panel of panels) {
            if (this._isLivePanel(panel) && Number(panel.panelId) === panelId)
                return panel;
        }
        return null;
    }
    _firstLivePanel() {
        const panels = Array.isArray(Main.panelManager?.panels) ? Main.panelManager.panels : [];
        for (const panel of panels) {
            if (this._isLivePanel(panel))
                return panel;
        }
        return null;
    }
    _isLivePanel(panel) {
        return !!panel && !panel._destroyed && !panel._disabled && Number.isFinite(Number(panel.panelId));
    }
    _defaultPanelId() {
        const panelOne = this._findPanel(1);
        if (panelOne)
            return 1;
        const first = this._firstLivePanel();
        return first ? Number(first.panelId) : 1;
    }
    _countApplets(box) {
        if (!box)
            return 0;
        return box.get_children().filter(child => child._delegate instanceof Applet.Applet).length;
    }
};
