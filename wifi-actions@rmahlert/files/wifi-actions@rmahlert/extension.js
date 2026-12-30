// Wi-Fi Actions for Cinnamon. All changes are confined to live applet instances.
// SPDX-License-Identifier: GPL-3.0-or-later
const AppletManager = imports.ui.appletManager;
const Main = imports.ui.main;
const PopupMenu = imports.ui.popupMenu;
const Mainloop = imports.mainloop;
const Gettext = imports.gettext;
const GLib = imports.gi.GLib;
const Gio = imports.gi.Gio;
const NM = imports.gi.NM;
const St = imports.gi.St;
const GObject = imports.gi.GObject;

let domain = 'wifi-actions@rmahlert';

function _(text) {
    return Gettext.dgettext(domain, text);
}

const NETWORK = 'network@cinnamon.org';
const OPEN_NETWORK = 1; // NMAccessPointSecurity.NONE in the stock applet
const LANDING_PAGE = 'http://neverssl.com/';
const adapters = new Map();
let boundMenu = null;
let openSignal = 0;
let destroySignal = 0;
let settingsSignal = 0;
let lookupSource = 0;
let running = false;

// Restore inherited methods as inherited methods. Leave later customizations alone.
function wrap(object, key, decorate) {
    const own = Object.prototype.hasOwnProperty.call(object, key);
    const original = object[key];
    const replacement = decorate(original);
    object[key] = replacement;
    return () => {
        if (object[key] !== replacement) return;
        if (own) object[key] = original;
        else delete object[key];
    };
}

function current(wifi, connection) {
    const dev = wifi.device;
    return !!connection && wifi._activeConnection === connection &&
        dev.state === NM.DeviceState.ACTIVATED &&
        dev.get_active_connection() === connection &&
        dev.mode !== NM['80211Mode'].AP;
}

function signInText(device) {
    // AF_UNSPEC reads the adapter's own cached result without initiating a probe.
    const state = device.get_connectivity(0);
    if (state === NM.ConnectivityState.FULL) return '';
    if (state === NM.ConnectivityState.PORTAL) return _("Sign in with browser…");
    return _("Try Wi-Fi sign-in…");
}

function actionButton(text, callback, focusable) {
    const button = new St.Button({
        label: text, style_class: 'button', reactive: true, track_hover: true,
        can_focus: focusable, style: 'padding: 2px 10px; min-width: 6em;'
    });
    button.connect('clicked', callback);
    return button;
}

function openSignInPage() {
    // Use an ordinary HTTP navigation so the access point can redirect it.
    // No address from the access point is passed directly to a URI handler.
    try {
        Gio.AppInfo.launch_default_for_uri_async(LANDING_PAGE, global.create_app_launch_context(),
            null, (source, result) => {
                try {
                    Gio.AppInfo.launch_default_for_uri_finish(result);
                } catch (error) {
                    Main.notifyError(_("Unable to open the browser"), error.message);
                }
            });
    } catch (error) {
        Main.notifyError(_("Unable to open the browser"), error.message);
    }
}

function leaveNetwork(device) {
    try {
        device.disconnect_async(null, (source, result) => {
            try {
                source.disconnect_finish(result);
            } catch (error) {
                Main.notifyError(_("Unable to disconnect Wi-Fi"), error.message);
            }
        });
    } catch (error) {
        Main.notifyError(_("Unable to disconnect Wi-Fi"), error.message);
    }
}

class WirelessMenu {
    constructor(wifi, menu) {
        this.wifi = wifi;
        this.menu = menu;
        this.rows = null;
        this.undo = [];
        this.items = new Map();
        this.signalIds = [];
        this.closed = false;
    }

    attach() {
        const w = this.wifi;
        // The native applet computes insertion indices using only actual networks.
        // Account for the sign-in row without changing the More threshold.
        this.undo.push(wrap(w.section, 'addMenuItem', original => (item, index) => {
            if (this.rows && index > 0) index++;
            const result = original.call(w.section, item, index);
            if (item === w._activeConnectionItem) this.refresh();
            return result;
        }));
        this.undo.push(wrap(w, '_createNetworkItem', original => (ap, position) => {
            const result = original.call(w, ap, position);
            try { this.decorate(ap); } catch (error) { global.logError(error); }
            return result;
        }));
        // A connection transition can replace every row, including the focused one.
        this.undo.push(wrap(w, '_clearSection', original => (...args) => {
            try { this.parkFocus(w.section.actor); } catch (error) { global.logError(error); }
            return original.apply(w, args);
        }));
        this.onDestroy = w.section.connect('destroy', () => this.dispose(true));
        for (const key of ['state', 'active-connection', 'ip4-connectivity', 'ip6-connectivity']) {
            this.signalIds.push(w.device.connect('notify::' + key, () => this.refresh()));
        }
        for (const ap of w._networks) this.decorate(ap);
        this.refresh();
    }

    parkFocus(container) {
        const focus = global.stage.get_key_focus();
        if (this.menu.isOpen && focus && container.contains(focus))
            this.menu.actor.grab_key_focus();
    }

    decorate(ap) {
        if (!ap || !ap.item) return;
        // When multiple profiles share a name, the leaf (profile) does the connecting.
        const children = ap.item.menu ? ap.item.menu._getMenuItems() : [ap.item];
        for (const item of children) {
            if (this.items.has(item) || typeof item.activate !== 'function' ||
                !item.addActor || !item.removeActor || item === this.wifi._activeConnectionItem)
                continue;
            const button = actionButton(_("Connect"), () => {
                if (this.menu.isOpen && !this.closed && this.items.has(item) &&
                    this.wifi._networks.includes(ap) && this.wifi._activeNetwork !== ap)
                    item.activate(null);
            }, false);
            // The row remains the keyboard target. St.Button consumes its own pointer
            // release, so clicking Connect dispatches exactly one native activation.
            item.addActor(button, {align: St.Align.END});
            let undo = () => {};
            // Protected networks may need a password or an enterprise dialog.
            if (ap.security === OPEN_NETWORK) {
                undo = wrap(item, 'activate', original => (event, keep) => {
                    if (this.closed || !this.menu.isOpen)
                        return original.call(item, event, keep);
                    try { this.parkFocus(this.wifi.section.actor); } catch (error) { global.logError(error); }
                    return original.call(item, event, true);
                });
            }
            const id = item.connect('destroy', () => {
                undo();
                this.items.delete(item);
            });
            this.items.set(item, () => {
                undo();
                item.disconnect(id);
                item.removeActor(button);
                button.destroy();
            });
        }
    }

    refresh() {
        if (this.closed) return;
        try {
            const w = this.wifi;
            const connection = w._activeConnection;
            const anchor = w._activeConnectionItem;
            const active = anchor && current(w, connection);
            if (this.rows && (!active || this.rows.connection !== connection ||
                              this.rows.anchor !== anchor)) this.removeRows();
            if (!active) return;
            const label = signInText(w.device);
            if (!this.rows) {
                if (w.section._getMenuItems()[0] !== anchor) return;
                const sign = new PopupMenu.PopupImageMenuItem(label, 'web-browser-symbolic');
                const rows = {sign, leave: null, connection, anchor};
                const valid = () => !this.closed && this.rows === rows &&
                    this.menu.isOpen && current(w, connection);
                // Register before the menu's automatic close handler.
                sign.connect('activate', () => {
                    if (!valid() || !signInText(w.device)) return;
                    openSignInPage();
                });
                const leave = actionButton(_("Disconnect"), () => {
                    if (!valid()) return;
                    this.parkFocus(anchor.actor);
                    leaveNetwork(w.device);
                }, true);
                rows.leave = leave;
                leave.connect('destroy', () => { rows.leave = null; });
                sign.connect('destroy', () => {
                    if (this.rows === rows) this.rows = null;
                    if (rows.leave) {
                        anchor.removeActor(leave);
                        leave.destroy();
                    }
                });
                anchor.addActor(leave, {align: St.Align.END, span: -1});
                w.section.addMenuItem(sign, 1);
                this.rows = rows;
            }
            const sign = this.rows.sign;
            if (!label && sign.actor.visible) this.parkFocus(sign.actor);
            sign.label.set_text(label);
            sign.actor.visible = !!label;
        } catch (error) { global.logError(error); }
    }

    removeRows() {
        if (!this.rows) return;
        const rows = this.rows;
        this.rows = null;
        this.parkFocus(rows.sign.actor);
        if (rows.leave) this.parkFocus(rows.leave);
        rows.sign.destroy();
    }

    dispose(destroyed = false) {
        if (this.closed) return;
        this.closed = true;
        adapters.delete(this.wifi);
        for (const undo of this.undo.reverse()) undo();
        for (const undo of this.items.values()) undo();
        this.items.clear();
        // NM.Device.disconnect is a network operation. Remove signal handlers
        // with GObject's method so unloading this extension never disconnects Wi-Fi.
        for (const id of this.signalIds)
            GObject.Object.prototype.disconnect.call(this.wifi.device, id);
        if (!destroyed) {
            if (this.onDestroy) this.wifi.section.disconnect(this.onDestroy);
            this.removeRows();
        }
    }
}

function sync(applet) {
    const wireless = applet._devices && applet._devices.wireless;
    const devices = wireless && wireless.devices || [];
    for (const [w, view] of adapters) {
        if (!devices.includes(w)) view.dispose();
    }
    for (const w of devices) {
        if (adapters.has(w)) {
            adapters.get(w).refresh();
            continue;
        }
        if (!w.device || !w.section || !Array.isArray(w._networks) ||
            typeof w.device.get_connectivity !== 'function' ||
            typeof w.device.get_active_connection !== 'function' ||
            typeof w.section._getMenuItems !== 'function' ||
            typeof w.section.addMenuItem !== 'function' ||
            typeof w._clearSection !== 'function' ||
            typeof w._createNetworkItem !== 'function') continue;
        const view = new WirelessMenu(w, applet.menu);
        adapters.set(w, view);
        try {
            view.attach();
        } catch (error) {
            view.dispose();
            global.logError(error);
        }
    }
}

function unbind(destroyed = false) {
    if (boundMenu && !destroyed) {
        boundMenu.disconnect(openSignal);
        boundMenu.disconnect(destroySignal);
    }
    boundMenu = null;
    for (const view of adapters.values()) view.dispose();
}

function bind() {
    const applet = AppletManager.get_object_for_uuid(NETWORK, NETWORK);
    if (!applet || !applet.menu || !applet._devices || !applet._devices.wireless) {
        if (boundMenu) unbind();
        return false;
    }
    if (applet.menu !== boundMenu) {
        unbind();
        boundMenu = applet.menu;
        openSignal = boundMenu.connect('open-state-changed', (menu, open) => {
            if (open) sync(applet);
        });
        destroySignal = boundMenu.connect('destroy', () => {
            unbind(true);
            if (running) findApplet(true);
        });
    }
    sync(applet);
    return true;
}

function findApplet(defer) {
    if (lookupSource) Mainloop.source_remove(lookupSource);
    lookupSource = 0;
    if (!defer && bind()) return;
    // The network applet creates its NM.Client asynchronously on desktop startup.
    let remaining = 60;
    lookupSource = Mainloop.timeout_add(500, () => {
        if (running && !bind() && --remaining > 0)
            return GLib.SOURCE_CONTINUE;
        lookupSource = 0;
        return GLib.SOURCE_REMOVE;
    });
}

function init(metadata) {
    domain = metadata.uuid;
    Gettext.bindtextdomain(domain, GLib.get_home_dir() + '/.local/share/locale');
}

function enable() {
    if (running) return;
    running = true;
    settingsSignal = global.settings.connect('changed::enabled-applets', () => findApplet(true));
    findApplet(false);
}

function disable() {
    running = false;
    if (lookupSource) Mainloop.source_remove(lookupSource);
    if (settingsSignal) global.settings.disconnect(settingsSignal);
    settingsSignal = lookupSource = 0;
    unbind();
}
