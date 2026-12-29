"use strict";
// appContextMenu.js - The single context menu shared by grid items and search results.
const Clutter = imports.gi.Clutter;
const Gtk = imports.gi.Gtk;
const St = imports.gi.St;
const Main = imports.ui.main;
const Mainloop = imports.mainloop;
const PopupMenu = imports.ui.popupMenu;
const Util = imports.misc.util;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const AppSearch = Extension.appSearch;
const AppIcons = Extension.appIcons;
const AppActions = Extension.appActions;
const Theme = Extension.theme;
const Lifecycle = Extension.lifecycle;
const _ = Extension.constants.translate;
const MAX_CONTEXT_WINDOWS = 12;
const POINTER_GAP = 2;
// Cinnamon's PanelLoc values for horizontal panels.
const PANEL_TOP = 0, PANEL_BOTTOM = 1;
function _addLeadingMenuIcon(menuItem, iconName) {
    if (!menuItem || typeof menuItem.addActor !== 'function')
        return;
    let icon = new St.Icon({
        style_class: 'popup-menu-icon',
        icon_name: iconName,
        icon_type: St.IconType.SYMBOLIC
    });
    menuItem.addActor(icon, { span: 0, position: 0 });
}
function _createMenuItem(label, iconName) {
    if (iconName) {
        return new PopupMenu.PopupIconMenuItem(label, iconName, St.IconType.SYMBOLIC);
    }
    return new PopupMenu.PopupMenuItem(label);
}
function _syncHoverAfterPopup(sourceActor) {
    const targets = [];
    try {
        const [x, y] = global.get_pointer();
        for (let actor = global.stage.get_actor_at_pos?.(Clutter.PickMode.REACTIVE, x, y) ?? null; actor && !actor.is_finalized(); actor = actor.get_parent())
            targets.push(actor);
    }
    catch (_error) { }
    if (sourceActor && !sourceActor.is_finalized())
        targets.push(sourceActor);
    for (const actor of targets) {
        if (actor.track_hover && typeof actor.sync_hover === 'function') {
            try {
                actor.sync_hover();
            }
            catch (_error) { }
        }
    }
}
// Keep Cinnamon's modal dismissal/keyboard handling, but let app surfaces
// receive pointer feedback while the popup owns keyboard focus. passEvents
// would also let outside clicks launch apps through an open menu.
class AppContextMenuManager extends PopupMenu.PopupMenuManager {
    _shouldBlockEvent(event) {
        const type = event.type();
        if (type === Clutter.EventType.ENTER || type === Clutter.EventType.LEAVE ||
            type === Clutter.EventType.MOTION) {
            for (let actor = event.get_source(); actor && !actor.is_finalized(); actor = actor.get_parent()) {
                if (actor._overviewGridIndex !== undefined || actor._overviewSearchIndex !== undefined)
                    return false;
            }
        }
        return super._shouldBlockEvent(event);
    }
    // Cinnamon consumes the press that dismisses a popup. On the Overview's
    // fixed controls (view switcher, search entry) that made the first click
    // after a context menu do nothing. Close and let that press through;
    // launch surfaces and the background still only dismiss.
    _onEventCapture(actor, event) {
        const menu = this._activeMenu;
        const source = event.get_source();
        if (this.grabbed && menu && source && event.type() === Clutter.EventType.BUTTON_PRESS &&
            !menu.actor.contains(source) && !menu.sourceActor?.contains(source)) {
            for (let target = source; target && !target.is_finalized(); target = target.get_parent()) {
                if (target._overviewPassDismissClick) {
                    // close(false) releases the popup's modal grab synchronously.
                    menu.close(false);
                    return false;
                }
            }
        }
        return super._onEventCapture(actor, event);
    }
}
// Native PopupMenu centers a TOP menu on its source. Search rows span the
// panel, so that put the menu far from the pointer. Its _calculatePosition()
// takes the horizontal center from _slidePosition (stage x) when set, then
// clamps to the monitor's work area and flips above the source when there is
// no room below; set that center so the menu starts at the pointer, or ends
// at the source's right edge, before every native position pass. For a pointer
// the top edge follows it as well, or the bottom edge without room below.
function _verticalWorkArea([x, y]) {
    const index = Main.layoutManager.findMonitorIndexAt(x, y);
    const monitor = Main.layoutManager.monitors[index] ?? Main.layoutManager.primaryMonitor;
    let top = monitor.y, bottom = monitor.y + monitor.height;
    // The panels the native pass keeps clear of, while they are visible.
    for (const panel of Main.panelManager.getPanelsInMonitor?.(index) ?? []) {
        if (!panel?.actor || !panel.getIsVisible?.())
            continue;
        if (panel.panelPosition === PANEL_TOP)
            top += panel.actor.height;
        else if (panel.panelPosition === PANEL_BOTTOM)
            bottom -= panel.actor.height;
    }
    return [top, bottom];
}
function _placeBesideSource(menu, sourceActor, pointer) {
    const native = menu._calculatePosition;
    if (typeof native !== 'function')
        return;
    menu._calculatePosition = function () {
        // As the native pass does: a hidden menu measures with its box shown.
        if (!this.actor.visible)
            this.box.show();
        const [, , width, height] = this.actor.get_preferred_size();
        const [sourceX] = sourceActor.get_transformed_position();
        const [sourceWidth] = sourceActor.get_transformed_size();
        const left = pointer ? pointer[0] : sourceX + sourceWidth - width;
        this._slidePosition = left + width / 2;
        const [x, y] = native.call(this);
        if (!pointer)
            return [x, y];
        const [top, bottom] = _verticalWorkArea(pointer);
        // The gap keeps the pointer off the menu: an item activates on every
        // button release, including the one that ends this right click.
        const below = pointer[1] + POINTER_GAP + height <= bottom;
        // Decides which way the native open animation grows.
        this.sideFlipped = !below;
        const wanted = below ? pointer[1] + POINTER_GAP : pointer[1] - POINTER_GAP - height;
        return [x, Math.round(Math.max(top, Math.min(wanted, bottom - height)))];
    };
}
function _isContextMenuSpec(target) {
    return !!target && typeof target === 'object' && Array.isArray(target.items);
}
var AppContextMenuController = class AppContextMenuController {
    constructor() {
        this._focusIdleId = 0;
        this._init();
    }
    _init() {
        this._menu = null;
        this._menuManager = null;
        this._menuOwner = null;
        this._sourceActor = null;
        this._sourceDestroyId = 0;
        this._destroyIdleId = 0;
        this._destroyed = false;
    }
    _styleMenuItem(item) {
        // Cinnamon's menu rows show their label but give the row no name.
        Extension.constants.nameFromLabel(item.actor, item.label);
        Theme.bindMenuRow(item);
    }
    _addAction(menu, label, iconName, callback) {
        let item = _createMenuItem(label, iconName);
        this._styleMenuItem(item);
        item.connect('activate', () => {
            if (menu.isOpen)
                menu.close(false);
            try {
                callback();
            }
            catch (e) {
                global.logError('Overview app context action failed', e);
            }
        });
        menu.addMenuItem(item);
        return item;
    }
    _addSeparator(menu) {
        let sep = new PopupMenu.PopupSeparatorMenuItem();
        Theme.bindMenuSeparator(sep);
        menu.addMenuItem(sep);
    }
    _addTitle(menu, title) {
        let titleItem = new PopupMenu.PopupMenuItem(title);
        titleItem.setSensitive(false);
        titleItem.actor.add_style_class_name('popup-subtitle-menu-item');
        Extension.constants.nameFromLabel(titleItem.actor, titleItem.label);
        menu.actor.accessible_name = title;
        Theme.bind(titleItem.actor, 'heading');
        Theme.bind(titleItem.label, 'heading');
        menu.addMenuItem(titleItem);
        this._addSeparator(menu);
    }
    _populateSpec(menu, spec) {
        this._addTitle(menu, AppSearch.singleLine(spec.title, 72) || _('Open'));
        let pendingSeparator = false, hasItems = false;
        for (const entry of spec.items) {
            if (!entry) {
                pendingSeparator = true;
                continue;
            }
            if (!entry.action && !entry.submenu?.length)
                continue;
            if (pendingSeparator && hasItems)
                this._addSeparator(menu);
            pendingSeparator = false;
            hasItems = true;
            if (entry.submenu?.length) {
                const submenu = new PopupMenu.PopupSubMenuMenuItem(entry.label);
                _addLeadingMenuIcon(submenu, entry.icon);
                this._styleMenuItem(submenu);
                Extension.constants.manageMenuAnimations(submenu.menu);
                submenu.menu.actor.add_style_class_name('overview-app-context-submenu');
                menu.addMenuItem(submenu);
                for (const child of entry.submenu) {
                    const item = _createMenuItem(child.label, child.icon);
                    this._styleMenuItem(item);
                    item.connect('activate', () => {
                        if (menu.isOpen)
                            menu.close(false);
                        try {
                            child.action?.();
                        }
                        catch (e) {
                            global.logError('Overview context action failed', e);
                        }
                    });
                    submenu.menu.addMenuItem(item);
                }
            }
            else if (entry.action) {
                this._addAction(menu, entry.label, entry.icon, entry.action);
            }
        }
    }
    _populate(menu, app) {
        let appName = AppSearch.singleLine(app.get_name(), 72) || _('Application');
        this._addTitle(menu, appName);
        this._addAction(menu, _('Open'), 'xsi-media-playback-start', () => AppActions.activateApp(app));
        let canOpenNewWindow = typeof app.open_new_window === 'function';
        try {
            if (canOpenNewWindow &&
                typeof app.can_open_new_window === 'function') {
                canOpenNewWindow = app.can_open_new_window();
            }
        }
        catch (e) { }
        if (canOpenNewWindow) {
            this._addAction(menu, _('Open a new window'), 'xsi-list-add', () => AppActions.openNewAppWindow(app));
        }
        let windows = AppActions.getAppWindows(app);
        if (windows.length > 0) {
            this._addSeparator(menu);
            if (windows.length === 1) {
                this._addAction(menu, _('Show the open window'), AppIcons.windowFocusIconName(), () => Main.activateWindow(windows[0], global.get_current_time()));
            }
            else {
                let windowsSubmenu = new PopupMenu.PopupSubMenuMenuItem(_('Open windows (%d)').format(windows.length));
                _addLeadingMenuIcon(windowsSubmenu, AppIcons.windowFocusIconName());
                this._styleMenuItem(windowsSubmenu);
                Extension.constants.manageMenuAnimations(windowsSubmenu.menu);
                // PopupSubMenu is an inline ScrollView, not a PopupMenu.
                // Keep its native class; setCustomStyleClass exists only on
                // the top-level menu in Cinnamon 6.6. It belongs to the
                // parent surface and must remain transparent.
                windowsSubmenu.menu.actor.add_style_class_name('overview-app-context-submenu');
                menu.addMenuItem(windowsSubmenu);
                let count = Math.min(windows.length, MAX_CONTEXT_WINDOWS);
                for (let i = 0; i < count; i++) {
                    let window = windows[i];
                    let rawTitle = '';
                    try {
                        if (window && window.get_title)
                            rawTitle = window.get_title();
                    }
                    catch (e) { }
                    let title = AppSearch.singleLine(rawTitle, 72) ||
                        _('Window %d').format(i + 1);
                    let item = _createMenuItem(title, AppIcons.windowFocusIconName());
                    this._styleMenuItem(item);
                    item.connect('activate', () => {
                        if (menu.isOpen)
                            menu.close(false);
                        Main.activateWindow(window, global.get_current_time());
                    });
                    windowsSubmenu.menu.addMenuItem(item);
                }
                if (windows.length > count) {
                    let remaining = new PopupMenu.PopupMenuItem(_('%d more windows').format(windows.length - count));
                    remaining.setSensitive(false);
                    Theme.bind(remaining.actor, 'heading');
                    Theme.bind(remaining.label, 'heading');
                    windowsSubmenu.menu.addMenuItem(remaining);
                }
            }
        }
        let appInfo = null;
        let actions = [];
        try {
            appInfo = typeof app.get_app_info === 'function'
                ? app.get_app_info()
                : null;
            actions = appInfo && typeof appInfo.list_actions === 'function'
                ? Array.from(appInfo.list_actions() || [])
                : [];
        }
        catch (e) {
            actions = [];
        }
        if (appInfo && actions.length > 0) {
            this._addSeparator(menu);
            for (let i = 0; i < actions.length; i++) {
                let action = actions[i];
                let rawActionLabel = action;
                try {
                    rawActionLabel = appInfo.get_action_name(action);
                }
                catch (e) { }
                let actionLabel = AppSearch.singleLine(rawActionLabel, 72) || action;
                let actionIcon = null;
                try {
                    if (typeof Util.getDesktopActionIcon === 'function')
                        actionIcon = Util.getDesktopActionIcon(action);
                }
                catch (e) { }
                this._addAction(menu, actionLabel, actionIcon || 'xsi-media-playback-start', () => {
                    appInfo.launch_action(action, global.create_app_launch_context());
                    if (Main.overview)
                        Main.overview.hide();
                });
            }
        }
        if (Main.gpu_offload_supported &&
            typeof app.launch_offloaded === 'function') {
            this._addSeparator(menu);
            this._addAction(menu, _('Run with dedicated GPU'), 'xsi-cpu', () => {
                app.launch_offloaded(0, [], -1);
                if (Main.overview)
                    Main.overview.hide();
            });
        }
        if (windows.length > 0 && typeof app.request_quit === 'function') {
            this._addSeparator(menu);
            this._addAction(menu, windows.length > 1
                ? _('Close all windows')
                : _('Close window'), 'xsi-exit', () => app.request_quit());
        }
    }
    open(app, sourceActor, placement = null) {
        if (this._destroyed || !app || !sourceActor)
            return false;
        this.close(false);
        this._destroyCurrentMenu();
        // Cinnamon 6.6 takes (sourceActor, orientation). Its default alignment
        // centers on the source and clamps to that monitor's usable bounds.
        let menu = new PopupMenu.PopupMenu(sourceActor, St.Side.TOP);
        if (placement)
            _placeBesideSource(menu, sourceActor, placement.pointer);
        const onKey = placement?.onKey;
        // Rows and the native handlers (arrows, Return, Escape) see a key first.
        if (onKey)
            menu.actor.connect('key-press-event', (_actor, event) => onKey(event));
        Extension.constants.manageMenuAnimations(menu);
        menu.setCustomStyleClass('overview-app-context-menu');
        menu.box.add_style_class_name('cmo-menu overview-app-context-surface');
        Theme.bind(menu.actor, 'contextMenuFrame');
        Theme.bind(menu.box, 'contextMenu');
        Main.uiGroup.add_actor(menu.actor);
        menu.actor.hide();
        Theme.addMenuShadow(menu);
        // The popup owns a separate modal actor. Reusing the Overview's modal
        // owner would put the same actor on Main's modal stack twice.
        let owner = {
            actor: menu.actor,
            menuEventFilter: (event) => {
                // Native menus allow source events for toggle buttons; app
                // sources launch instead, so a fresh press only dismisses.
                if (event.type() === Clutter.EventType.BUTTON_PRESS &&
                    sourceActor.contains(event.get_source())) {
                    menu.close(false);
                    return true;
                }
                return false;
            }
        };
        let manager = new AppContextMenuManager(owner);
        manager.addMenu(menu);
        this._menu = menu;
        this._menuManager = manager;
        this._menuOwner = owner;
        this._sourceActor = sourceActor;
        this._sourceDestroyId = sourceActor.connect('destroy', () => {
            if (this._menu === menu) {
                if (menu.isOpen)
                    menu.close(false);
                this._destroyCurrentMenu();
            }
        });
        const previousFocus = global.stage.get_key_focus();
        menu.connect('open-state-changed', (currentMenu, isOpen) => {
            // Without an animation Cinnamon 6.8 hides the menu before it reads
            // the key focus, then leaves the keyboard on the stage, where the
            // arrows do nothing. The menu manager has already run here.
            const focus = global.stage.get_key_focus();
            if (!isOpen && (!focus || focus === global.stage) && previousFocus &&
                !previousFocus.is_finalized() && previousFocus.mapped)
                previousFocus.grab_key_focus();
            if (this._menu === currentMenu) {
                sourceActor._overviewSetContextMenuOpen?.(isOpen);
            }
            // The popup grab blocked crossing events, so a control the pointer
            // moved onto meanwhile (e.g. Windows) still thinks it is not hovered
            // and St.Button ignores its next click until the pointer leaves and
            // re-enters. Clutter already tracks the pointer actor; resync the
            // St hover state of that chain and of the menu's source.
            if (!isOpen)
                _syncHoverAfterPopup(sourceActor);
        });
        menu.connect('menu-animated-closed', currentMenu => {
            if (this._menu === currentMenu)
                this._scheduleDestroyCurrentMenu();
        });
        try {
            if (_isContextMenuSpec(app))
                this._populateSpec(menu, app);
            else
                this._populate(menu, app);
            // Set this before the native manager transfers focus to the popup.
            sourceActor._overviewSetContextMenuOpen?.(true);
            menu.open(Extension.constants.preferences.animations);
        }
        catch (e) {
            this._destroyCurrentMenu();
            global.logError('Overview app context menu failed to open', e);
            return false;
        }
        this._focusIdleId = Mainloop.idle_add(() => {
            this._focusIdleId = 0;
            if (this._menu === menu && menu.isOpen) {
                try {
                    menu.actor.navigate_focus(null, Gtk.DirectionType.DOWN, false);
                }
                catch (e) { }
            }
            return false;
        });
        return true;
    }
    _scheduleDestroyCurrentMenu() {
        if (this._destroyIdleId)
            return;
        this._destroyIdleId = Mainloop.idle_add(() => {
            this._destroyIdleId = 0;
            if (this._menu && !this._menu.isOpen)
                this._destroyCurrentMenu();
            return false;
        });
    }
    _destroyCurrentMenu() {
        if (this._focusIdleId) {
            Lifecycle.removeSource(this._focusIdleId);
            this._focusIdleId = 0;
        }
        if (this._destroyIdleId) {
            Lifecycle.removeSource(this._destroyIdleId);
            this._destroyIdleId = 0;
        }
        let menu = this._menu;
        let sourceActor = this._sourceActor;
        let sourceDestroyId = this._sourceDestroyId;
        this._menu = null;
        this._menuManager = null;
        this._menuOwner = null;
        this._sourceActor = null;
        this._sourceDestroyId = 0;
        if (sourceActor && sourceDestroyId) {
            try {
                sourceActor.disconnect(sourceDestroyId);
            }
            catch (e) { }
        }
        if (menu) {
            // Cinnamon normally clears this on paint. A menu destroyed before
            // that paint would leave the stage handler pointing at a dead actor.
            if (Main.popup_rendering_actor === menu.actor)
                Main.popup_rendering_actor = null;
            try {
                menu.destroy();
            }
            catch (e) { }
        }
        sourceActor?._overviewSetContextMenuOpen?.(false);
    }
    close(animate = true) {
        animate = animate && Extension.constants.preferences.animations;
        if (!this._menu)
            return;
        if (this._menu.isOpen) {
            this._menu.close(animate !== false);
            if (animate === false)
                this._destroyCurrentMenu();
        }
        else if (animate === false) {
            this._destroyCurrentMenu();
        }
    }
    isOpen() {
        return !!(this._menu && this._menu.isOpen);
    }
    destroy() {
        this._destroyed = true;
        this.close(false);
        this._destroyCurrentMenu();
    }
};
