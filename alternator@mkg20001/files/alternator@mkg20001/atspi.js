// Reads menu bars over the accessibility bus (AT-SPI). Everything is async raw D-Bus:
// libatspi's blocking calls would freeze the compositor whenever an app hangs.
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Util = imports.misc.util;

const ACCESSIBLE = 'org.a11y.atspi.Accessible';
const ACTION = 'org.a11y.atspi.Action';
const ROOT = '/org/a11y/atspi/accessible/root';
const TIMEOUT_MS = 2000;
const MAX_SEARCHED = 2000;
var FIND_MS = 1000;

const Role = {
    CHECK_BOX: 7, LIST: 31, MENU: 33, MENU_BAR: 34, MENU_ITEM: 35, PAGE_TAB: 37, PANEL: 39, POPUP_MENU: 41, BUTTON: 43,
    RADIO_BUTTON: 44, SCROLL_PANE: 49, SEPARATOR: 50, TABLE: 55, TEAROFF: 59, TEXT: 61, TOGGLE_BUTTON: 62, TREE: 65,
    TREE_TABLE: 66, DOCUMENT_WEB: 95, LIST_BOX: 98,
};
const BUTTONS = [Role.BUTTON, Role.TOGGLE_BUTTON, Role.CHECK_BOX, Role.RADIO_BUTTON];
// Window content that is never part of a top bar, and can be huge
const CONTENT = [Role.LIST, Role.MENU, Role.MENU_BAR, Role.MENU_ITEM, Role.PAGE_TAB, Role.SCROLL_PANE, Role.TABLE,
    Role.TEXT, Role.TREE, Role.TREE_TABLE, Role.DOCUMENT_WEB, Role.LIST_BOX];
const TOP_BAR_HEIGHT = 120; // px from the top of the window, room for tabs plus a toolbar
const RELATION_POPUP_FOR = 15;
const State = { ACTIVE: 1, CHECKED: 4, ENABLED: 8, SENSITIVE: 24, SHOWING: 25, VISIBLE: 30, HAS_POPUP: 42 };
const has = (state, bit) => (state[bit >> 5] & (1 << (bit & 31))) !== 0;
const isEnabled = state => has(state, State.ENABLED) || has(state, State.SENSITIVE);
const plain = label => label.replace(/\s*(…|\.\.\.)$/, '');

function dbusCall(conn, dest, path, iface, method, args = null, timeout = TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
        conn.call(dest, path, iface, method, args, null, Gio.DBusCallFlags.NONE, timeout, null, (c, res) => {
            try {
                resolve(c.call_finish(res).recursiveUnpack());
            } catch (e) {
                reject(e);
            }
        });
    });
}

var MenuReader = class MenuReader {
    constructor() {
        this._timeouts = new Set();
    }

    /** Never resolves once the reader is closed, which ends whatever was waiting. */
    sleep(ms) {
        return new Promise(resolve => {
            if (this._closed)
                return;
            const id = Util.setTimeout(() => {
                this._timeouts.delete(id);
                resolve();
            }, ms);
            this._timeouts.add(id);
        });
    }

    async _connect() {
        if (this._bus && !this._bus.is_closed())
            return;
        const [address] = await dbusCall(Gio.DBus.session, 'org.a11y.Bus', '/org/a11y/bus', 'org.a11y.Bus', 'GetAddress');
        const bus = await new Promise((resolve, reject) => {
            Gio.DBusConnection.new_for_address(address,
                Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
                null, null, (_, res) => {
                    try {
                        resolve(Gio.DBusConnection.new_for_address_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
        bus.set_exit_on_close(false);
        if (this._closed) {
            bus.close(null, null);
            throw new Error('the reader was closed');
        }
        this._bus = bus;
    }

    close() {
        this._closed = true;
        this._timeouts.forEach(id => Util.clearTimeout(id));
        this._timeouts.clear();
        // A palette closed by this may still be putting the app's menu back to its first page
        Promise.resolve(this._leaving).then(() => {
            if (this._bus && !this._bus.is_closed())
                this._bus.close(null, null);
        });
    }

    _status(method, signature, ...args) {
        return dbusCall(Gio.DBus.session, 'org.a11y.Bus', '/org/a11y/bus', 'org.freedesktop.DBus.Properties', method,
            new GLib.Variant(signature, ['org.a11y.Status', 'IsEnabled', ...args]));
    }

    /** While this is off, GTK apps still show up, but Qt ones and Firefox don't. */
    async isAccessibilityEnabled() {
        return (await this._status('Get', '(ss)'))[0];
    }

    setAccessibilityEnabled(enabled) {
        return this._status('Set', '(ssv)', new GLib.Variant('b', enabled));
    }

    _call([dest, path], iface, method, args, timeout) {
        return dbusCall(this._bus, dest, path, iface, method, args, timeout);
    }

    async _prop(ref, iface, name) {
        return (await this._call(ref, 'org.freedesktop.DBus.Properties', 'Get', new GLib.Variant('(ss)', [iface, name])))[0];
    }

    async _children(ref) {
        return (await this._call(ref, ACCESSIBLE, 'GetChildren'))[0];
    }

    async _describe(ref) {
        const [name, [role], [state]] = await Promise.all([
            this._prop(ref, ACCESSIBLE, 'Name'),
            this._call(ref, ACCESSIBLE, 'GetRole'),
            this._call(ref, ACCESSIBLE, 'GetState'),
        ]);
        return { ref, name, role, state };
    }

    // Widgets come and go while we walk; one that vanished or hangs is just left out.
    async _describeAll(refs) {
        const results = await Promise.allSettled(refs.map(r => this._describe(r)));
        return results.filter(r => r.status === 'fulfilled').map(r => r.value);
    }

    async _pid(ref) {
        const [pid] = await dbusCall(this._bus, 'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
            'GetConnectionUnixProcessID', new GLib.Variant('(s)', [ref[0]]));
        return pid;
    }

    /**
     * Resolves to the accessible frame of the focused window ({pid, title}), or null.
     * Call it before grabbing the keyboard: a grab makes the app drop its ACTIVE state.
     */
    async findFrame({ pid, title }) {
        await this._connect();
        const apps = await this._children(['org.a11y.atspi.Registry', ROOT]);
        const pids = await Promise.allSettled(apps.map(a => this._pid(a)));
        const own = apps.filter((_, i) => pids[i].value === pid);

        const deadline = GLib.get_monotonic_time() + FIND_MS * 1000;
        for (;;) {
            // Sandboxed apps connect through a proxy with another pid
            const lists = await Promise.allSettled((own.length ? own : apps).map(a => this._children(a)));
            const frames = await this._describeAll(lists.flatMap(l => l.value ?? []));

            const active = frames.filter(f => has(f.state, State.ACTIVE) && (own.length || f.name === title));
            const titled = frames.filter(f => f.name === title);
            for (const candidates of [active, titled, own.length ? frames : []]) {
                if (candidates.length === 1)
                    return candidates[0];
                if (candidates.length > 1)
                    break; // running an entry in the wrong window is worse than running none
            }
            if (!frames.length || !(own.length || titled.length))
                return null;
            // The held hotkey is a grab as well, so ACTIVE may only be back once the keys are released
            if (GLib.get_monotonic_time() > deadline) {
                global.logWarning(`alternator: cannot identify the window among ${frames.length}: ${active.length} active, ${titled.length} with its title`);
                return null;
            }
            await this.sleep(20);
        }
    }

    /** Walks the visible window once for its menu bar, closed GTK 3 popovers and named buttons. */
    async _scan(frame, isGtk) {
        const found = { bar: null, popovers: [], buttons: [] };
        let level = [{ ...frame, parent: null }], searched = 0;
        while (level.length && searched < MAX_SEARCHED) {
            const lists = await Promise.allSettled(level.map(async parent =>
                (await this._children(parent.ref)).map(ref => ({ ref, parent }))));
            const refs = lists.flatMap(l => l.value ?? []).slice(0, MAX_SEARCHED - searched);
            searched += refs.length;
            const described = await Promise.allSettled(refs.map(async ({ ref, parent }) => ({ ...await this._describe(ref), parent })));
            const nodes = described.flatMap(d => d.value ?? []);
            level = [];
            for (const node of nodes) {
                const showing = has(node.state, State.SHOWING);
                if (node.role === Role.MENU_BAR)
                    found.bar ??= node;
                // GTK 3 keeps popovers as hidden children of the window, with their entries already in place
                else if (isGtk && node.parent.ref === frame.ref && node.role === Role.PANEL && !has(node.state, State.VISIBLE))
                    found.popovers.push(node);
                else if (showing && BUTTONS.includes(node.role) && node.name && isEnabled(node.state))
                    found.buttons.push(node);
                if (showing && !CONTENT.includes(node.role))
                    level.push(node);
            }
        }
        return found;
    }

    /** The entries of a popover, if it belongs to a named button that is on screen. */
    async _menuEntries(popover) {
        const [relations] = await this._call(popover.ref, ACCESSIBLE, 'GetRelationSet');
        const opener = relations.find(([type]) => type === RELATION_POPUP_FOR)?.[1][0];
        if (!opener)
            return [];
        const { name, role, state } = await this._describe(opener);
        return name && BUTTONS.includes(role) && has(state, State.SHOWING) ? this._popoverEntries(popover, [name]) : [];
    }

    async _popoverEntries(popover, path) {
        const entries = [];
        let level = [popover.ref], searched = 0;
        while (level.length && searched < MAX_SEARCHED) {
            const lists = await Promise.allSettled(level.map(r => this._children(r)));
            const refs = lists.flatMap(l => l.value ?? []).slice(0, MAX_SEARCHED - searched);
            searched += refs.length;
            const nodes = await this._describeAll(refs);
            entries.push(...nodes.filter(n => n.name && isEnabled(n.state) && has(n.state, State.VISIBLE) &&
                (BUTTONS.includes(n.role) || n.role === Role.MENU_ITEM)));
            level = nodes.filter(n => !BUTTONS.includes(n.role)).map(n => n.ref);
        }
        return entries.map(({ ref, name, state }) =>
            ({ ref, label: name, path, popover, checked: has(state, State.CHECKED), accel: '' }));
    }

    /**
     * Pressing a submenu in a GTK 3 popover swaps the popover's page for one with a back button of the same name.
     * Resolves to the entries of that page, or null if the item was no submenu. They only work while their page is
     * the current one, so leaveSubmenu() must wait until one has run or the user gave up.
     */
    async _submenu(item) {
        await this.sleep(50);
        const page = await this._popoverEntries(item.popover, [...item.path, item.label]);
        const back = page.find(e => e.label === item.label);
        if (!back || page.some(e => e.ref[1] === item.ref[1])) // the page didn't change
            return null;
        const backs = [back, ...item.backs ?? []];
        return page.filter(e => e !== back).map(e => ({ ...e, backs }));
    }

    leaveSubmenu(backs) {
        this._leaving = this._pressAll(backs);
        return this._leaving;
    }

    async _pressAll(backs) {
        try {
            for (const back of backs)
                await this._press(back);
        } catch (e) {
            global.logWarning(`alternator: could not leave the submenu: ${e.message}`); // its window may be gone
        }
    }

    async _topBarEntries(buttons, barName) {
        const inBar = await Promise.allSettled(buttons.map(async ({ ref }) => {
            const [[, y, , height]] = await this._call(ref, 'org.a11y.atspi.Component', 'GetExtents', new GLib.Variant('(u)', [1]));
            return y >= 0 && y < TOP_BAR_HEIGHT && height > 0;
        }));
        const byName = new Map();
        for (const button of buttons.filter((_, i) => inBar[i].value)) {
            const other = byName.get(button.name);
            let ancestor = button.parent;
            while (ancestor && ancestor !== other)
                ancestor = ancestor.parent;
            // GTK 4 wraps menu buttons in a button of the same name that can't be pressed
            if (!other || ancestor)
                byName.set(button.name, button);
        }
        return Promise.all([...byName.values()].map(async ({ ref, name, state }) => {
            // Icon buttons often only say what they do in the description ("Firefox": "Open application menu")
            const description = await this._prop(ref, ACCESSIBLE, 'Description').catch(() => '');
            return {
                ref, label: description && description !== name ? `${name} – ${description}` : name, name,
                path: [barName], checked: has(state, State.CHECKED), isMenu: has(state, State.HAS_POPUP), accel: '',
            };
        }));
    }

    async _collect(refs, path, isGtk) {
        const nodes = await this._describeAll(refs);
        const lists = await Promise.all(nodes.map(async ({ ref, name, role, state }) => {
            if (role === Role.SEPARATOR || role === Role.TEAROFF)
                return [];
            // Qt wraps every submenu in an unnamed popup
            if (role === Role.POPUP_MENU)
                return this._collect(await this._children(ref), path, isGtk);
            if (!name || !isEnabled(state))
                return [];
            // Only GTK keeps VISIBLE meaningful while the menu is closed
            if (isGtk && !has(state, State.VISIBLE))
                return [];
            const children = await this._children(ref);
            if (children.length)
                return this._collect(children, [...path, name], isGtk);
            // A menu without children is filled on opening (Firefox): offer to open it
            return [{ ref, label: name, path, checked: has(state, State.CHECKED), isMenu: role === Role.MENU }];
        }).map(p => p.catch(() => [])));
        return lists.flat();
    }

    /** Resolves to the enabled entries of the frame's menu bar, menus and top bar; the latter are filed under barName. */
    async read(frame, barName) {
        const toolkit = await this._prop([frame.ref[0], ROOT], 'org.a11y.atspi.Application', 'ToolkitName');
        const isGtk3 = toolkit === 'gtk'; // GTK 4 says "GTK"
        const { bar, popovers, buttons } = await this._scan(frame, isGtk3);
        const [menuBar, topBar, ...menus] = await Promise.all([
            bar ? this._children(bar.ref).then(refs => this._collect(refs, [], isGtk3)) : [],
            this._topBarEntries(buttons, barName),
            ...popovers.map(p => this._menuEntries(p).catch(() => [])),
        ]);
        // Apps keep copies of a menu, e.g. for fullscreen, and toolbars largely repeat the menus
        const menuEntries = new Map(menus.flat().reverse().map(e => [[...e.path, e.label].join('\n'), e]));
        const entries = [...menuBar, ...[...menuEntries.values()].reverse()]; // the first of its name wins, in menu order
        const names = new Set(entries.map(e => plain(e.label)));
        entries.push(...topBar.filter(e => !names.has(plain(e.name))));
        return entries;
    }

    /**
     * The reply is "mnemonic;full mnemonic path;accelerator"; Qt leaves it empty.
     * Never use GetActions for this: it crashes Firefox (162) on menu entries.
     */
    async accelerator(item) {
        const [binding] = await this._call(item.ref, ACTION, 'GetKeyBinding', new GLib.Variant('(i)', [0]));
        return binding.split(';')[2] ?? '';
    }

    async _press(item) {
        try {
            const [ok] = await this._call(item.ref, ACTION, 'DoAction', new GLib.Variant('(i)', [0]));
            if (!ok)
                throw new Error('the application refused the action');
            return true;
        } catch (e) {
            // Apps that open a modal dialog may only reply once it is closed, and ones that quit never do
            if (e instanceof GLib.Error && (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.TIMED_OUT) ||
                e.matches(Gio.DBusError, Gio.DBusError.NO_REPLY)))
                return false;
            throw e;
        }
    }

    /** Runs the entry. Resolves to further entries if it turned out to be a submenu, else to null. */
    async activate(item) {
        const replied = await this._press(item);
        if (!item.popover)
            return null;
        const submenu = replied ? await this._submenu(item).catch(() => null) : null; // it may have closed the window
        if (!submenu && item.backs)
            await this.leaveSubmenu(item.backs);
        return submenu;
    }
};
