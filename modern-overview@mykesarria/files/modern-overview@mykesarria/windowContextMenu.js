"use strict";
// windowContextMenu.js - The context menu of a window preview and the one-menu-at-a-time state.
const Clutter = imports.gi.Clutter;
const Gtk = imports.gi.Gtk;
const Meta = imports.gi.Meta;
const St = imports.gi.St;
const Main = imports.ui.main;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const Lifecycle = Extension.lifecycle;
const Constants = Extension.constants;
const Theme = Extension.theme;
const _ = Extension.constants.translate;
const PopupMenu = imports.ui.popupMenu;
var menuShowing = null;
var menuClone = null;
var isContextMenuOpen = function isContextMenuOpen() {
    return !!menuShowing?.isOpen;
};
var closeContextMenu = function closeContextMenu(requestor = undefined, animate = true) {
    let requestorShowingMenu = !!menuClone && menuClone === requestor;
    if (menuShowing) {
        menuShowing.close(animate);
    }
    return requestorShowingMenu;
};
// The one window menu open at a time, opened for a preview clone. onClosed
// runs after the menu state is cleared.
var openWindowMenu = function openWindowMenu(clone, onClosed) {
    menuShowing = new WindowContextMenu(clone.actor, clone.metaWindow, () => {
        menuShowing = null;
        menuClone = null;
        onClosed();
    });
    menuClone = clone;
    menuShowing.toggle();
};
var WindowContextMenu = class WindowContextMenu {
    open(animate = true) {
        if (this.isOpen || this._destroyed)
            return;
        this._animateMenu = animate;
        const minimized = this.metaWindow.minimized;
        const maximized = !!this.metaWindow.get_maximized();
        this.itemCloseWindow.setSensitive(this.metaWindow.can_close?.() !== false);
        this.itemMinimizeWindow.label.set_text(minimized ? _("Restore") : _("Minimize"));
        this.itemMinimizeWindow.setSensitive(minimized || this.metaWindow.can_minimize?.() !== false);
        this.itemMaximizeWindow.label.set_text(maximized ? _("Unmaximize") : _("Maximize"));
        this.itemMaximizeWindow.setSensitive(maximized || this.metaWindow.can_maximize?.() !== false);
        PopupMenu.PopupComboMenu.prototype.open.call(this);
    }
    _onKeyFocusIn() {
        // Keep Cinnamon's menu anchor but skip a disabled first action.
        const item = [this.itemCloseWindow, this.itemMaximizeWindow, this.itemMinimizeWindow]
            .find(action => action.actor.can_focus) ?? this.itemOnAllWorkspaces;
        item.actor.grab_key_focus();
    }
    close(animate = true) {
        this._animateMenu = animate;
        PopupMenu.PopupComboMenu.prototype.close.call(this);
    }
    constructor(actor, metaWindow, onClose) {
        this._destroyed = false;
        this._sourceActor = null;
        this._sourceKeyId = 0;
        this._sourceDestroyId = 0;
        this._animateMenu = true;
        this._init(actor, metaWindow, onClose);
    }
    _init(actor, metaWindow, onClose) {
        PopupMenu.PopupComboMenu.prototype._init.call(this, actor);
        const ease = this.actor.ease;
        this.actor.ease = params => ease.call(this.actor, this._animateMenu && Constants.preferences.animations
            ? params : { ...params, duration: 0, delay: 0 });
        this.name = 'scale-window-context-menu';
        this.actor.add_style_class_name('cmo-menu overview-app-context-surface');
        Theme.bind(this.actor, 'contextMenu');
        Main.uiGroup.add_actor(this.actor);
        this.actor.hide();
        Theme.addMenuShadow(this);
        let orientation = St.Side.TOP;
        this.onClose = onClose;
        this._sourceActor = actor;
        this._sourceKeyId = actor.connect('key-press-event', this._onSourceKeyPress.bind(this));
        this._sourceDestroyId = actor.connect('destroy', () => this.destroy());
        this.connect('open-state-changed', this._onToggled.bind(this));
        this.metaWindow = metaWindow;
        this.actor.accessible_name = metaWindow.title;
        this.itemCloseWindow = new PopupMenu.PopupMenuItem(_("Close"));
        this.itemCloseWindow.connect('activate', this._onCloseWindowActivate.bind(this));
        this.itemMinimizeWindow = new PopupMenu.PopupMenuItem(_("Minimize"));
        this.itemMinimizeWindow.connect('activate', this._onMinimizeWindowActivate.bind(this));
        this.itemMaximizeWindow = new PopupMenu.PopupMenuItem(_("Maximize"));
        this.itemMaximizeWindow.connect('activate', this._onMaximizeWindowActivate.bind(this));
        this.itemMoveToLeftWorkspace = new PopupMenu.PopupMenuItem(_("Move to left workspace"));
        this.itemMoveToLeftWorkspace.connect('activate', this._onMoveToLeftWorkspace.bind(this));
        this.itemMoveToRightWorkspace = new PopupMenu.PopupMenuItem(_("Move to right workspace"));
        this.itemMoveToRightWorkspace.connect('activate', this._onMoveToRightWorkspace.bind(this));
        this.itemOnAllWorkspaces = new PopupMenu.PopupMenuItem(_("Visible on all workspaces"));
        this.itemOnAllWorkspaces.connect('activate', this._toggleOnAllWorkspaces.bind(this));
        let itemMoveToNewWorkspace = new PopupMenu.PopupMenuItem(_("Move to a new workspace"));
        itemMoveToNewWorkspace.connect('activate', () => {
            Main.moveWindowToNewWorkspace(metaWindow, true);
        });
        let monitorItems = [];
        if (Main.layoutManager.monitors.length > 1) {
            Main.layoutManager.monitors.forEach((monitor, index) => {
                if (index !== metaWindow.get_monitor()) {
                    let itemChangeMonitor = new PopupMenu.PopupMenuItem(_("Move to monitor %d").format(index + 1));
                    itemChangeMonitor.connect('activate', () => {
                        metaWindow.move_to_monitor(index);
                    });
                    monitorItems.push(itemChangeMonitor);
                }
            });
            monitorItems.push(new PopupMenu.PopupSeparatorMenuItem());
        }
        let items = [
            ...monitorItems,
            itemMoveToNewWorkspace,
            this.itemOnAllWorkspaces,
            this.itemMoveToLeftWorkspace,
            this.itemMoveToRightWorkspace,
            new PopupMenu.PopupSeparatorMenuItem(),
            this.itemMinimizeWindow,
            this.itemMaximizeWindow,
            this.itemCloseWindow
        ];
        (orientation == St.Side.BOTTOM ? items : items.reverse()).forEach(item => {
            if (item.label) {
                Constants.nameFromLabel(item.actor, item.label);
                Theme.bindMenuRow(item);
            }
            else {
                Theme.bindMenuSeparator(item);
            }
            this.addMenuItem(item);
        });
        this.setActiveItem(0);
    }
    _onToggled(actor, opening) {
        if (!opening) {
            this.destroy();
            return;
        }
        if (this.metaWindow.is_on_all_workspaces()) {
            this.itemOnAllWorkspaces.label.set_text(_("Only on this workspace"));
        }
        else {
            this.itemOnAllWorkspaces.label.set_text(_("Visible on all workspaces"));
        }
        let currentWorkspace = null;
        try {
            currentWorkspace = this.metaWindow.get_workspace();
        }
        catch (e) { }
        if (currentWorkspace) {
            let left = null;
            let right = null;
            try {
                left = currentWorkspace.get_neighbor(Meta.MotionDirection.LEFT);
            }
            catch (e) { }
            try {
                right = currentWorkspace.get_neighbor(Meta.MotionDirection.RIGHT);
            }
            catch (e) { }
            if (left && left !== currentWorkspace)
                this.itemMoveToLeftWorkspace.actor.show();
            else
                this.itemMoveToLeftWorkspace.actor.hide();
            if (right && right !== currentWorkspace)
                this.itemMoveToRightWorkspace.actor.show();
            else
                this.itemMoveToRightWorkspace.actor.hide();
        }
        else {
            // Muffin can temporarily detach a MetaWindow from a workspace
            // during sticky/workspace topology transitions. A context menu is
            // not allowed to turn that transient native state into a JS crash.
            this.itemMoveToLeftWorkspace.actor.hide();
            this.itemMoveToRightWorkspace.actor.hide();
        }
    }
    _onCloseWindowActivate(actor, event) {
        if (this.metaWindow.can_close?.() !== false)
            this.metaWindow.delete(global.get_current_time());
    }
    _onMinimizeWindowActivate(actor, event) {
        if (this.metaWindow.minimized) {
            this.metaWindow.unminimize();
        }
        else if (this.metaWindow.can_minimize?.() !== false) {
            this.metaWindow.minimize();
        }
    }
    _onMaximizeWindowActivate(actor, event) {
        if (this.metaWindow.get_maximized()) {
            this.metaWindow.unmaximize(Meta.MaximizeFlags.HORIZONTAL | Meta.MaximizeFlags.VERTICAL);
        }
        else if (this.metaWindow.can_maximize?.() !== false) {
            this.metaWindow.maximize(Meta.MaximizeFlags.HORIZONTAL | Meta.MaximizeFlags.VERTICAL);
        }
    }
    _onMoveToLeftWorkspace(actor, event) {
        let current = null;
        try {
            current = this.metaWindow.get_workspace();
        }
        catch (e) { }
        if (!current)
            return;
        let workspace = null;
        try {
            workspace = current.get_neighbor(Meta.MotionDirection.LEFT);
        }
        catch (e) { }
        if (workspace && workspace !== current)
            this.metaWindow.change_workspace(workspace);
    }
    _onMoveToRightWorkspace(actor, event) {
        let current = null;
        try {
            current = this.metaWindow.get_workspace();
        }
        catch (e) { }
        if (!current)
            return;
        let workspace = null;
        try {
            workspace = current.get_neighbor(Meta.MotionDirection.RIGHT);
        }
        catch (e) { }
        if (workspace && workspace !== current)
            this.metaWindow.change_workspace(workspace);
    }
    _toggleOnAllWorkspaces(actor, event) {
        if (this.metaWindow.is_on_all_workspaces())
            this.metaWindow.unstick();
        else
            this.metaWindow.stick();
    }
    _onSourceKeyPress(actor, event) {
        if (this._destroyed)
            return false;
        let symbol = event.get_key_symbol();
        if (symbol === Clutter.KEY_space ||
            symbol === Clutter.KEY_Return ||
            symbol === Clutter.KEY_KP_Enter) {
            this.toggle();
            return true;
        }
        else if (symbol === Clutter.KEY_Escape && this.isOpen) {
            this.close();
            return true;
        }
        else if (symbol === Clutter.KEY_Down) {
            if (!this.isOpen)
                this.toggle();
            this.actor.navigate_focus(null, Gtk.DirectionType.DOWN, false);
            return true;
        }
        else
            return false;
    }
    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        if (this._sourceActor) {
            for (const id of [this._sourceKeyId, this._sourceDestroyId]) {
                if (id) {
                    Lifecycle.disconnect(this._sourceActor, id);
                }
            }
        }
        this._sourceActor = null;
        this._sourceKeyId = this._sourceDestroyId = 0;
        try {
            this.onClose();
        }
        finally {
            PopupMenu.PopupComboMenu.prototype.destroy.call(this);
        }
    }
};
// Preserve Cinnamon's legacy popup prototype initialization.
Object.setPrototypeOf(WindowContextMenu.prototype, PopupMenu.PopupComboMenu.prototype);
