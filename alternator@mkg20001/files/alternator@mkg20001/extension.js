const Gettext = imports.gettext;
const Clutter = imports.gi.Clutter;
const GLib = imports.gi.GLib;
const GObject = imports.gi.GObject;
const Gtk = imports.gi.Gtk;
const Meta = imports.gi.Meta;
const Pango = imports.gi.Pango;
const St = imports.gi.St;
const Cinnamon = imports.gi.Cinnamon;
const SignalManager = imports.misc.signalManager;
const Main = imports.ui.main;
const ModalDialog = imports.ui.modalDialog;
const Settings = imports.ui.settings;

const Me = imports.ui.extension.getCurrentExtension();
const { MenuReader, FIND_MS } = Me.imports.atspi;
const { search } = Me.imports.search;

const MAX_ROWS = 12;
const HOTKEY = 'open';
const NEW_WINDOW_US = 1500 * 1000; // how long a window counts as opened by the entry that was run

Gettext.bindtextdomain(Me.uuid, GLib.get_home_dir() + '/.local/share/locale');

function _(text) {
    return Gettext.dgettext(Me.uuid, text);
}

const Palette = GObject.registerClass(
class AlternatorPalette extends ModalDialog.ModalDialog {
    _init(reader, title, entries, onActivate) {
        // Older themes have no style for dialogs, but all have one for menus
        super._init({ styleClass: 'menu alternator' });
        // Anchored at the top, so it doesn't jump while the list shrinks
        this.dialogLayout.set({ y_expand: true, y_align: Clutter.ActorAlign.START });
        this._reader = reader;
        this._onActivate = onActivate;
        this._items = [];
        this._hits = [];
        this._selected = 0;
        this._top = 0;
        this._alive = true;
        this.connect('destroy', () => {
            this._alive = false;
            const backs = this._items[0]?.backs;
            if (backs && !this._activated)
                this._reader.leaveSubmenu(backs);
        });

        this._entry = new St.Entry({
            style_class: 'run-dialog-entry',
            hint_text: _("Search the menu of %s").format(title),
            can_focus: true,
        });
        this.contentLayout.add_child(this._entry);
        this.setInitialKeyFocus(this._entry.clutter_text);
        this._entry.clutter_text.connect('text-changed', () => this._filter());
        this._entry.clutter_text.connect('key-press-event', (_actor, event) => this._onKey(event));

        this._status = new St.Label({ style_class: 'alternator-status', text: _("Reading the menu...") });
        this._status.clutter_text.line_wrap = true;
        this.contentLayout.add_child(this._status);

        this._list = new St.BoxLayout({ vertical: true });
        this.contentLayout.add_child(this._list);
        // Only MAX_ROWS actors exist and scroll over the hits; GIMP has ~800 entries
        this._rows = Array.from({ length: MAX_ROWS }, (_row, i) => this._addRow(i));
        this.contentLayout.connect('scroll-event', (_actor, event) => {
            const direction = event.get_scroll_direction();
            if (direction === Clutter.ScrollDirection.UP)
                this._select(this._selected - 1);
            else if (direction === Clutter.ScrollDirection.DOWN)
                this._select(this._selected + 1);
            return Clutter.EVENT_STOP;
        });
        this.contentLayout.reactive = true;
        this._load(title, entries);
    }

    _addRow(index) {
        const box = new St.BoxLayout({ style_class: 'popup-menu-item alternator-row', reactive: true, visible: false });
        const label = new St.Label({ x_expand: true });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
        const accel = new St.Label({ opacity: 160 });
        box.add_child(label);
        box.add_child(accel);
        box.connect('button-release-event', () => {
            this._activate(this._top + index);
            return Clutter.EVENT_STOP;
        });
        this._list.add_child(box);
        return { box, label, accel };
    }

    async _load(title, entries) {
        try {
            const items = await entries ?? [];
            const needsAccessibility = !items.length && !await this._reader.isAccessibilityEnabled();
            if (!this._alive)
                return;
            this._items = items;
            if (items.length)
                this._emptyText = _("No matching entry");
            else if (needsAccessibility)
                this._emptyText = _("No menu found in %s. Some apps only offer it while accessibility support is on, which you can change in the settings of this extension.").format(title);
            else
                this._emptyText = _("No accessible menu found in %s").format(title);
        } catch (e) {
            if (!this._alive)
                return;
            global.logError('alternator: reading the menu failed', e);
            this._emptyText = _("Could not read the menu: %s").format(e.message);
        }
        this._filter();
    }

    _filter() {
        if (!this._emptyText) // still loading
            return;
        this._hits = search(this._items, this._entry.text);
        this._top = 0;
        this._select(0);
    }

    _select(index) {
        this._selected = Math.max(0, Math.min(index, this._hits.length - 1));
        this._top = Math.max(this._selected - MAX_ROWS + 1, Math.min(this._top, this._selected));
        this._render();
    }

    _render() {
        this._status.visible = !this._hits.length;
        this._status.text = this._emptyText;
        this._rows.forEach(({ box, label, accel }, i) => {
            const item = this._hits[this._top + i];
            box.visible = !!item;
            if (!item)
                return;
            label.text = (item.checked ? '✓ ' : '') + [...item.path, item.label].join(' › ') + (item.isMenu ? ' ›' : '');
            if (this._top + i === this._selected)
                box.add_style_pseudo_class('active');
            else
                box.remove_style_pseudo_class('active');
            accel.text = item.accel ?? '';
            if (item.accel === undefined)
                this._loadAccel(item);
        });
    }

    async _loadAccel(item) {
        item.accel = '';
        try {
            const [key, mods] = Gtk.accelerator_parse(await this._reader.accelerator(item));
            item.accel = key ? Gtk.accelerator_get_label(key, mods) : '';
        } catch (e) {
            global.logWarning(`alternator: no shortcut for ${item.label}: ${e.message}`);
        }
        const row = this._alive && this._rows[this._hits.indexOf(item) - this._top];
        if (row)
            row.accel.text = item.accel;
    }

    _onKey(event) {
        switch (event.get_key_symbol()) {
        case Clutter.KEY_Escape:
            this.close();
            break;
        case Clutter.KEY_Return:
        case Clutter.KEY_KP_Enter:
            this._activate(this._selected);
            break;
        case Clutter.KEY_Up:
            this._select(this._selected - 1);
            break;
        case Clutter.KEY_Down:
            this._select(this._selected + 1);
            break;
        case Clutter.KEY_Page_Up:
            this._select(this._selected - MAX_ROWS);
            break;
        case Clutter.KEY_Page_Down:
            this._select(this._selected + MAX_ROWS);
            break;
        default:
            return Clutter.EVENT_PROPAGATE;
        }
        return Clutter.EVENT_STOP;
    }

    _activate(index) {
        const item = this._hits[index];
        if (!item)
            return;
        this._activated = true;
        // Drops our input grab first, so the app can focus or open its own popups
        this.close();
        this._onActivate(item);
    }
});

class Alternator {
    constructor(uuid) {
        this._uuid = uuid; // needed by addXletHotKey
        this._reader = new MenuReader();
        this._focusUntil = 0;
        this._signals = new SignalManager.SignalManager();
        this._signals.connect(global.display, 'window-created', (_display, window) => this._focusNewWindow(window));
        this._settings = new Settings.ExtensionSettings(this, uuid);
        this._settings.bind('keybinding', 'keybinding', () => this._bindKey());
        this._settings.bind('enable-accessibility', 'enableAccessibility', enabled => this._setAccessibility(enabled));
        this._bindKey();
        if (this.enableAccessibility) // off means leaving it as it is, unless the user just turned it off
            this._setAccessibility(true);
    }

    _setAccessibility(enabled) {
        this._reader.setAccessibilityEnabled(enabled)
            .catch(e => global.logError('alternator: changing accessibility support failed', e));
    }

    _bindKey() {
        // SYSTEM_MODAL so that the hotkey also closes our own dialog
        Main.keybindingManager.addXletHotKey(this, HOTKEY, this.keybinding, () => this._onHotkey(), undefined,
            Cinnamon.ActionMode.NORMAL | Cinnamon.ActionMode.SYSTEM_MODAL);
    }

    _onHotkey() {
        // Muffin drops key repeats itself, but not while our palette is open: holding the keys would close it again
        const event = Clutter.get_current_event();
        if (!event || !(event.get_flags() & Clutter.EventFlags.REPEATED))
            this.toggle();
    }

    async toggle() {
        if (this._palette) {
            this._palette.close();
            return;
        }
        const window = global.display.focus_window;
        if (!window || this._opening || Main.modalCount > 0)
            return;

        const title = window.title ?? '';
        const frame = this._reader.findFrame({ pid: window.get_pid(), title });
        // The palette's grab would hide which window is active, so find it first, but don't let a hung app block us
        this._pid = window.get_pid();
        this._opening = true;
        await Promise.race([
            frame.catch(() => {}), // reported by the palette
            this._reader.sleep(FIND_MS + 200),
        ]);
        this._opening = false;
        if (this._destroyed || global.display.focus_window !== window || Main.modalCount > 0)
            return;

        this._open(title, frame.then(f => f && this._reader.read(f, _("Top bar"))));
    }

    _open(title, entries) {
        const palette = this._palette = new Palette(this._reader, title, entries, item => this._run(item));
        palette.connect('destroy', () => {
            if (this._palette === palette)
                this._palette = null;
        });
        if (!palette.open())
            palette.destroy();
    }

    async _run(item) {
        this._focusUntil = GLib.get_monotonic_time() + NEW_WINDOW_US;
        try {
            const submenu = await this._reader.activate(item);
            if (submenu && !this._destroyed && Main.modalCount === 0)
                this._open(item.label, Promise.resolve(submenu));
            else if (submenu)
                this._reader.leaveSubmenu(submenu[0]?.backs ?? []);
        } catch (e) {
            if (this._destroyed)
                return;
            global.logError(`alternator: activating ${item.label} failed`, e);
            Main.notifyError(_("Could not run \"%s\"").format(item.label), e.message);
        }
    }

    // Accessibility actions carry no user timestamp, so focus stealing prevention would leave new dialogs unfocused
    async _focusNewWindow(window) {
        if (GLib.get_monotonic_time() >= this._focusUntil)
            return;
        await this._reader.sleep(100); // until it is mapped
        const focus = global.display.focus_window;
        const types = [Meta.WindowType.NORMAL, Meta.WindowType.DIALOG, Meta.WindowType.MODAL_DIALOG];
        if (window.get_compositor_private() && window.get_pid() === this._pid && types.includes(window.get_window_type()) &&
            focus !== window && (!focus || focus.get_pid() === this._pid))
            window.activate(global.get_current_time());
    }

    destroy() {
        this._destroyed = true;
        Main.keybindingManager.removeXletHotKey(this, HOTKEY);
        this._signals.disconnectAllSignals();
        this._settings.finalize();
        if (this._palette) {
            this._palette.popModal();
            this._palette.destroy();
        }
        this._reader.close();
    }
}

let uuid;
var alternator = null;

function init(meta) {
    uuid = meta.uuid;
}

function enable() {
    alternator = new Alternator(uuid);
}

function disable() {
    alternator.destroy();
    alternator = null;
}
