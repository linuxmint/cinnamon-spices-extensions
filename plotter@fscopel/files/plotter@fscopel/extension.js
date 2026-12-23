// Plotter — FancyZones-style window zones for Cinnamon.
//
// Hold Shift while dragging a window: the active layout's zones appear on
// the monitor under the pointer, and dropping snaps the window into the
// highlighted zone.
//
// Layouts come from two JSON files with the same format:
//   templates.json                    built-in templates, shipped here
//   ~/.config/plotter/layouts.json    the user's own layouts (reloaded on save)
// Zone coordinates are fractions (0..1) of the monitor's work area, so every
// layout works at any resolution. A user layout with the same id as a
// template replaces it.
//
// The visual layout editor lives in editor.js and saves into the user file.
//
// Each monitor can have its own layout: the primary monitor uses the
// "layout" setting (the picker in Settings); other monitors use the layout
// last chosen on them with the cycle hotkey or the editor, keyed by
// connector name (e.g. "HDMI-1") so it survives rearranging screens.

const { Clutter, Gio, GLib, Meta, St } = imports.gi;
const Main = imports.ui.main;
const Settings = imports.ui.settings;
// Cinnamon 6.8+ loads an extension's own modules through
// getCurrentExtension(); 6.0-6.6 only have the CommonJS-style loader below.
function importEditor() {
    const Extension = imports.ui.extension;
    if (typeof Extension.getCurrentExtension === 'function')
        return Extension.getCurrentExtension().imports.editor;
    return require('./editor');
}
const Editor = importEditor();

// Translations: Cinnamon Spices compiles po/*.po into this domain.
const Gettext = imports.gettext;
const UUID = 'plotter@fscopel';
Gettext.bindtextdomain(UUID, GLib.build_filenamev([GLib.get_user_data_dir(), 'locale']));

function _(str) {
    return Gettext.dgettext(UUID, str);
}

// Fills %s placeholders in order, so translators get whole sentences.
function fmt(str, ...args) {
    let i = 0;
    return str.replace(/%s/g, () => String(args[i++]));
}

const POLL_MS = 16;            // pointer/Shift polling interval while dragging
const PREVIEW_MS = 3000;       // how long the layout preview stays up
const RELOAD_DEBOUNCE_MS = 300;
const RESTORE_DRAG_PX = 8;     // movement before a plain drag restores the size
const SNAP_TOLERANCE_PX = 40;  // apps with size steps (terminals) land near, not on, the zone
const SNAP_SETTLE_MS = 250;    // when to read back the size an app actually took

const USER_DIR = GLib.build_filenamev([GLib.get_user_config_dir(), 'plotter']);
const USER_FILE = GLib.build_filenamev([USER_DIR, 'layouts.json']);

const EXAMPLE_USER_FILE = {
    _help: 'Add your own layouts here. x, y, w, h are fractions (0 to 1) of the ' +
           'screen area. Save the file and Plotter picks the changes up right ' +
           'away; pick the layout in System Settings > Extensions > Plotter.',
    layouts: [
        {
            id: 'example-30-70',
            name: 'Example: 30 / 70',
            zones: [
                { x: 0.0, y: 0, w: 0.3, h: 1 },
                { x: 0.3, y: 0, w: 0.7, h: 1 },
            ],
        },
    ],
};

// ---- layouts -------------------------------------------------------------

// Reads and parses a JSON file without blocking the main loop.
// Resolves to { data, error }: data is null when the file doesn't exist,
// error is a readable message when it can't be read or parsed.
function readJsonAsync(path) {
    const file = Gio.File.new_for_path(path);
    return new Promise(resolve => {
        file.load_contents_async(null, (f, res) => {
            try {
                const [, bytes] = f.load_contents_finish(res);
                resolve({ data: JSON.parse(new TextDecoder().decode(bytes)), error: null });
            } catch (e) {
                if (e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                    resolve({ data: null, error: null });
                else
                    resolve({ data: null, error: e.message });
            }
        });
    });
}

// Writes a text file (creating its folder) without blocking the main loop.
function writeTextAsync(path, text) {
    GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
    const file = Gio.File.new_for_path(path);
    const bytes = new GLib.Bytes(new TextEncoder().encode(text));
    return new Promise((resolve, reject) => {
        file.replace_contents_bytes_async(bytes, null, false, Gio.FileCreateFlags.NONE, null, (f, res) => {
            try {
                f.replace_contents_finish(res);
                resolve();
            } catch (e) {
                reject(e);
            }
        });
    });
}

function isFraction(v) {
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
}

// Returns an error message, or null if the layout is usable.
function validateLayout(layout) {
    if (!layout || typeof layout.id !== 'string' || layout.id === '')
        return _('A layout needs a non-empty "id".');
    if (!Array.isArray(layout.zones) || layout.zones.length === 0)
        return fmt(_('Layout "%s" needs at least one zone.'), layout.id);
    for (const [i, z] of layout.zones.entries()) {
        const ok = z && isFraction(z.x) && isFraction(z.y) &&
            isFraction(z.w) && isFraction(z.h) && z.w > 0 && z.h > 0 &&
            z.x + z.w <= 1.001 && z.y + z.h <= 1.001;
        if (!ok)
            return fmt(_('Layout "%s", zone %s: x, y, w and h must be fractions between 0 and 1 that stay inside the screen.'),
                layout.id, i + 1);
    }
    return null;
}

class LayoutStore {
    constructor(extensionPath, onChanged) {
        this._templatesPath = GLib.build_filenamev([extensionPath, 'templates.json']);
        this._onChanged = onChanged;
        this._monitor = null;
        this._reloadId = 0;
        this._generation = 0;      // ignores reloads that finish out of order
        this._stopped = false;
        this._templates = [];      // validated templates
        this._userData = null;     // parsed user file, as last read or saved
        this._userError = null;    // why the user file couldn't be read, if so
        this.layouts = [];
    }

    async start() {
        const userMissing = await this.reload();
        if (this._stopped)
            return;
        if (userMissing) {
            this._userData = EXAMPLE_USER_FILE;
            this._rebuild();
            try {
                await writeTextAsync(USER_FILE, JSON.stringify(EXAMPLE_USER_FILE, null, 4) + '\n');
            } catch (e) {
                global.logError(`Plotter: could not create ${USER_FILE}: ${e.message}`);
            }
        }
        if (this._stopped)
            return;
        const file = Gio.File.new_for_path(USER_FILE);
        this._monitor = file.monitor_file(Gio.FileMonitorFlags.WATCH_MOVES, null);
        this._monitor.connect('changed', () => this._scheduleReload());
    }

    stop() {
        this._stopped = true;
        if (this._monitor) {
            this._monitor.cancel();
            this._monitor = null;
        }
        if (this._reloadId) {
            GLib.source_remove(this._reloadId);
            this._reloadId = 0;
        }
    }

    get(id) {
        return this.layouts.find(l => l.id === id) || this.layouts[0] || null;
    }

    // Re-reads both files. Resolves to true when the user file doesn't exist.
    async reload() {
        const generation = ++this._generation;
        const [templates, user] = await Promise.all([
            readJsonAsync(this._templatesPath),
            readJsonAsync(USER_FILE),
        ]);
        if (this._stopped || generation !== this._generation)
            return false;

        if (templates.error)
            Main.notifyError(_('Plotter: could not read layouts'), `templates.json: ${templates.error}`);
        if (user.error)
            Main.notifyError(_('Plotter: could not read layouts'), `${USER_FILE}: ${user.error}`);

        this._templates = this._validate(templates.data, 'templates.json');
        this._userData = user.error ? null : user.data;
        this._userError = user.error;
        this._rebuild();
        return !user.error && user.data === null;
    }

    isUserLayout(id) {
        return !!this._userIds && this._userIds.has(id);
    }

    // An id based on the name that no existing layout uses yet.
    uniqueId(name) {
        const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'layout';
        let id = base;
        for (let n = 2; this.layouts.some(l => l.id === id); n++)
            id = `${base}-${n}`;
        return id;
    }

    // Insert or replace (by id) a layout in the user's layouts. It's usable
    // right away; the file is written in the background. Throws with a
    // readable message if the file can't be safely updated.
    saveUserLayout(layout) {
        if (this._userError) {
            // Never overwrite a file we couldn't parse: it may hold the
            // user's hand-written layouts with a typo in them.
            throw new Error(fmt(_("%s has an error, so it wasn't overwritten. Fix it and save again. (%s)"),
                USER_FILE, this._userError));
        }
        const data = JSON.parse(JSON.stringify(this._userData || { layouts: [] }));
        if (!Array.isArray(data.layouts))
            data.layouts = [];
        const entry = { id: layout.id, name: layout.name, zones: layout.zones };
        const i = data.layouts.findIndex(l => l && l.id === layout.id);
        if (i >= 0)
            data.layouts[i] = entry;
        else
            data.layouts.push(entry);

        this._userData = data;
        this._rebuild();
        writeTextAsync(USER_FILE, formatLayoutsFile(data)).catch(e =>
            Main.notifyError(_('Plotter: could not save layouts'), `${USER_FILE}: ${e.message}`));
    }

    // Combine templates and user layouts: user layouts replace templates
    // with the same id; new ones go last.
    _rebuild() {
        const user = this._validate(this._userData, USER_FILE);
        const byId = new Map(this._templates.map(l => [l.id, l]));
        for (const l of user)
            byId.set(l.id, l);
        this.layouts = [...byId.values()];
        this._userIds = new Set(user.map(l => l.id));
        this._onChanged();
    }

    _validate(data, label) {
        const list = data && Array.isArray(data.layouts) ? data.layouts : [];
        const valid = [];
        for (const layout of list) {
            const err = validateLayout(layout);
            if (err) {
                Main.notifyError(_('Plotter: skipped a layout'), `${label}: ${err}`);
                continue;
            }
            valid.push({ id: layout.id, name: layout.name || layout.id, zones: layout.zones });
        }
        return valid;
    }

    _scheduleReload() {
        if (this._reloadId)
            GLib.source_remove(this._reloadId);
        this._reloadId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RELOAD_DEBOUNCE_MS, () => {
            this._reloadId = 0;
            this.reload().catch(e => global.logError(`Plotter: reload failed: ${e}`));
            return GLib.SOURCE_REMOVE;
        });
    }
}

// Pretty JSON with one zone per line, like templates.json.
function formatLayoutsFile(data) {
    return JSON.stringify(data, null, 4).replace(
        /\{\s*"x": ([^,]+),\s*"y": ([^,]+),\s*"w": ([^,]+),\s*"h": ([^\s}]+)\s*\}/g,
        '{ "x": $1, "y": $2, "w": $3, "h": $4 }') + '\n';
}

// ---- overlay -------------------------------------------------------------

// Zone rectangles in pixels for one monitor. Insetting the work area by half
// a gap, then each zone by half a gap, gives an even gap at the screen edges
// and between zones. gapX is used left/right, gapY above/below.
function computeZones(layout, monitorIndex, gapX, gapY = gapX) {
    const ws = global.workspace_manager.get_active_workspace();
    const wa = ws.get_work_area_for_monitor(monitorIndex);
    const halfX = gapX / 2, halfY = gapY / 2;
    const ax = wa.x + halfX, ay = wa.y + halfY;
    const aw = wa.width - gapX, ah = wa.height - gapY;

    return layout.zones.map(z => {
        const x0 = Math.round(ax + z.x * aw);
        const y0 = Math.round(ay + z.y * ah);
        const x1 = Math.round(ax + (z.x + z.w) * aw);
        const y1 = Math.round(ay + (z.y + z.h) * ah);
        return {
            x: Math.round(x0 + halfX),
            y: Math.round(y0 + halfY),
            width: Math.max(1, x1 - x0 - gapX),
            height: Math.max(1, y1 - y0 - gapY),
        };
    });
}

function monitorAt(x, y) {
    for (const m of Main.layoutManager.monitors) {
        if (x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height)
            return m.index;
    }
    return Main.layoutManager.primaryIndex;
}

// Parses "rgba(r, g, b, a)", "rgb(r, g, b)" or "#rrggbb" into [r, g, b, a].
function parseColor(str, fallback) {
    const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(str || '');
    if (m)
        return [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]];
    const h = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(str || '');
    if (h)
        return [parseInt(h[1], 16), parseInt(h[2], 16), parseInt(h[3], 16), 1];
    return fallback;
}

// Inline style for a zone: the chosen fill, plus a border in the same
// colour but much more opaque so the zone edges stay visible.
function zoneStyle(color) {
    const [r, g, b, a] = color.map((v, i) => i < 3 ? Math.round(v) : v);
    const borderAlpha = Math.min(1, a + 0.55).toFixed(2);
    return `background-color: rgba(${r}, ${g}, ${b}, ${a.toFixed(2)}); ` +
           `border-color: rgba(${r}, ${g}, ${b}, ${borderAlpha});`;
}

function rectsOverlap(a, b) {
    return Math.min(a.x + a.width, b.x + b.width) > Math.max(a.x, b.x) &&
           Math.min(a.y + a.height, b.y + b.height) > Math.max(a.y, b.y);
}

function boundingRect(rects) {
    const x0 = Math.min(...rects.map(r => r.x)), y0 = Math.min(...rects.map(r => r.y));
    const x1 = Math.max(...rects.map(r => r.x + r.width)), y1 = Math.max(...rects.map(r => r.y + r.height));
    return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

// The zones covered when spanning a set of zones: start with the box around
// them, then keep adding any zone that pokes into the box (growing the box)
// until it stops changing. Gaps between zones count as inside the box, so
// the result is always a clean rectangle of zones.
function spanZones(zones, start) {
    const set = new Set(start);
    let box = boundingRect([...set].map(j => zones[j]));
    let grew = true;
    while (grew) {
        grew = false;
        zones.forEach((z, i) => {
            if (!set.has(i) && rectsOverlap(z, box)) {
                set.add(i);
                box = boundingRect([...set].map(j => zones[j]));
                grew = true;
            }
        });
    }
    return { indices: [...set], rect: box };
}

class ZoneOverlay {
    // title: optional text shown in the middle of the monitor (layout preview).
    constructor(zones, monitorIndex, { showNumbers, title, zoneColor, highlightColor }) {
        this.zones = zones;
        this.monitorIndex = monitorIndex;
        this.active = [];          // indices of highlighted zones
        this.targetRect = null;    // where a drop would put the window
        this._normalStyle = zoneStyle(zoneColor);
        this._activeStyle = zoneStyle(highlightColor);

        this.actor = new St.Widget({
            reactive: false,
            x: 0,
            y: 0,
            width: global.stage.width,
            height: global.stage.height,
        });
        // Add to the stage first so children can be styled and measured.
        Main.uiGroup.add_child(this.actor);

        this._zoneActors = zones.map((z, i) => {
            const actor = new St.Widget({
                style_class: 'plotter-zone',
                style: this._normalStyle,
                reactive: false,
                x: z.x,
                y: z.y,
                width: z.width,
                height: z.height,
                layout_manager: new Clutter.BinLayout(),
            });
            if (showNumbers) {
                actor.add_child(new St.Label({
                    style_class: 'plotter-zone-label',
                    text: String(i + 1),
                    x_expand: true,
                    y_expand: true,
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }
            this.actor.add_child(actor);
            return actor;
        });

        if (title) {
            const m = Main.layoutManager.monitors[monitorIndex];
            const label = new St.Label({ style_class: 'plotter-preview-title', text: title });
            this.actor.add_child(label);
            // Centre on the monitor once the label knows its size.
            const [, natW] = label.get_preferred_width(-1);
            const [, natH] = label.get_preferred_height(-1);
            label.set_position(Math.round(m.x + (m.width - natW) / 2),
                Math.round(m.y + (m.height - natH) / 2));
        }
    }

    // Every zone within `px` pixels of (x, y): more than one when the pointer
    // is near the line between zones.
    zonesNear(x, y, px) {
        const out = [];
        this.zones.forEach((z, i) => {
            const dx = Math.max(z.x - x, 0, x - (z.x + z.width - 1));
            const dy = Math.max(z.y - y, 0, y - (z.y + z.height - 1));
            if (dx * dx + dy * dy <= px * px)
                out.push(i);
        });
        return out;
    }

    // The zone under (x, y), or the nearest one when the pointer is in a gap
    // or at the screen edge, so a drop never falls "between" zones.
    zoneIndexAt(x, y) {
        let best = -1, bestDist = Infinity;
        this.zones.forEach((z, i) => {
            const dx = Math.max(z.x - x, 0, x - (z.x + z.width - 1));
            const dy = Math.max(z.y - y, 0, y - (z.y + z.height - 1));
            const dist = dx * dx + dy * dy;
            if (dist < bestDist) {
                best = i;
                bestDist = dist;
            }
        });
        return best;
    }

    // Highlight a set of zones; the drop target is the box around them.
    setActive(indices) {
        const key = indices.slice().sort((a, b) => a - b).join(',');
        if (key === this.active.slice().sort((a, b) => a - b).join(','))
            return;
        for (const i of this.active)
            this._zoneActors[i].style = this._normalStyle;
        for (const i of indices)
            this._zoneActors[i].style = this._activeStyle;
        this.active = indices;
        this.targetRect = indices.length
            ? boundingRect(indices.map(i => this.zones[i]))
            : null;
    }

    destroy() {
        this.actor.destroy();
    }
}

// ---- extension -----------------------------------------------------------

class Plotter {
    constructor(metadata) {
        this._metadata = metadata;
        this._signalIds = [];
        this._window = null;       // window currently being dragged
        this._state = 'idle';      // 'idle' | 'muffin' | 'ours' (see drag tracking)
        this._grabActor = null;
        this._pollId = 0;
        this._overlay = null;      // drag overlay
        this._preview = null;      // layout-switch preview
        this._previewId = 0;
        this._hotkeyName = `${metadata.uuid}-cycle`;
        this._editorHotkeyName = `${metadata.uuid}-editor`;
        this._editor = null;
        this._spanAnchor = -1;     // zone where Ctrl was pressed (spanning)
        this._connectors = new Map();   // monitor index -> connector name
        // Windows Plotter snapped: window -> { original: {width, height},
        // snapped: frame rect after snapping, unmanagedId }.
        this._snapped = new Map();
    }

    enable() {
        this.settings = new Settings.ExtensionSettings(this, this._metadata.uuid);
        this.settings.bind('layout', 'layoutId',
            () => this._showPreview(Main.layoutManager.primaryIndex));
        this.settings.bind('monitor-layouts', 'monitorLayouts');
        this.settings.bind('zone-color', 'zoneColor');
        this.settings.bind('highlight-color', 'highlightColor');
        this.settings.bind('gap', 'gap');
        this.settings.bind('vertical-gap', 'verticalGap');
        this.settings.bind('edge-span', 'edgeSpan');
        this.settings.bind('restore-size', 'restoreSize');
        this.settings.bind('show-numbers', 'showNumbers');
        this.settings.bind('cycle-hotkey', 'cycleHotkey', () => this._bindHotkey());
        this.settings.bind('editor-hotkey', 'editorHotkey', () => this._bindHotkey());

        this._store = new LayoutStore(this._metadata.path, () => this._onLayoutsChanged());
        this._store.start().catch(e => global.logError(`Plotter: could not load layouts: ${e}`));
        this._bindHotkey();

        const display = global.display;
        // Muffin emits (display, display, window, op) here, while other
        // versions emit (display, window, op): always take the last two.
        this._signalIds.push(display.connect('grab-op-begin', (...args) =>
            this._onGrabBegin(args[args.length - 2], args[args.length - 1])));
        this._signalIds.push(display.connect('grab-op-end',
            () => this._onGrabEnd()));

        this._refreshConnectors();
        this._monitorsChangedId = Main.layoutManager.connect('monitors-changed',
            () => this._onMonitorsChanged());
        this._workareasChangedId = display.connect('workareas-changed', () => {
            // Panels moved or resized: rebuild the overlay on the next poll.
            this._destroyOverlay();
        });
    }

    disable() {
        this._signalIds.forEach(id => global.display.disconnect(id));
        this._signalIds = [];
        Main.layoutManager.disconnect(this._monitorsChangedId);
        for (const [window, entry] of this._snapped)
            window.disconnect(entry.unmanagedId);
        this._snapped.clear();
        global.display.disconnect(this._workareasChangedId);
        Main.keybindingManager.removeHotKey(this._hotkeyName);
        Main.keybindingManager.removeHotKey(this._editorHotkeyName);
        if (this._editor)
            this._editor.close();
        this._resetDrag();
        this._hidePreview();
        this._store.stop();
        this.settings.finalize();
    }

    // Called by the "Open my layouts file" button in the settings.
    openLayoutsFile() {
        try {
            Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(USER_FILE).get_uri(), null);
        } catch (e) {
            Main.notifyError(_('Plotter: could not open the layouts file'), e.message);
        }
    }

    // Called by the settings buttons.
    editCurrentLayout() {
        this._openEditor(false);
    }

    createNewLayout() {
        this._openEditor(true);
    }

    // ---- editor ----

    _openEditor(blank) {
        if (this._editor || this._state !== 'idle')
            return;
        const [x, y] = global.get_pointer();
        const monitorIndex = monitorAt(x, y);
        const current = this._layoutFor(monitorIndex);
        if (!current && !blank)
            return;
        this._hidePreview();

        const source = blank
            ? { id: null, name: _('New layout'), zones: [{ x: 0, y: 0, w: 1, h: 1 }] }
            : current;
        const isUser = !blank && this._store.isUserLayout(source.id);

        // Templates are never changed in place: saving one creates a copy.
        const saveModes = isUser
            ? [{ label: _('Save'), asNew: false }, { label: _('Save as new'), asNew: true }]
            : [{ label: blank ? _('Save') : _('Save as my layout'), asNew: true }];

        try {
            this._editor = new Editor.LayoutEditor({
                monitorIndex,
                layout: {
                    id: source.id,
                    name: isUser || blank ? source.name : fmt(_('%s (custom)'), source.name),
                    zones: source.zones,
                },
                saveModes,
                onSave: (layout, asNew) => this._saveFromEditor(source, layout, asNew, monitorIndex),
                onClose: () => {
                    this._editor = null;
                },
            });
        } catch (e) {
            this._editor = null;
            Main.notifyError(_('Plotter: could not open the layout editor'), e.message);
        }
    }

    _saveFromEditor(source, layout, asNew, monitorIndex) {
        const id = asNew ? this._store.uniqueId(layout.name) : source.id;
        try {
            this._store.saveUserLayout({ id, name: layout.name, zones: layout.zones });
        } catch (e) {
            return e.message;
        }
        this._setLayoutFor(monitorIndex, id);
        // Show the saved layout once the editor has closed.
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._showPreview(monitorIndex);
            return GLib.SOURCE_REMOVE;
        });
        return null;
    }

    // ---- layouts ----

    // Muffin only offers connector -> index, so probe the usual connector
    // names to build index -> connector.
    _refreshConnectors() {
        this._connectors.clear();
        const mm = Meta.MonitorManager.get();
        const prefixes = ['DP', 'HDMI', 'HDMI-A', 'eDP', 'DVI-D', 'DVI-I', 'VGA', 'DisplayPort', 'LVDS', 'Virtual', 'None'];
        for (const prefix of prefixes) {
            for (let n = 0; n <= 9; n++) {
                for (const name of [`${prefix}-${n}`, `${prefix}${n}`]) {
                    const index = mm.get_monitor_for_connector(name);
                    if (index >= 0 && !this._connectors.has(index))
                        this._connectors.set(index, name);
                }
            }
        }
    }

    _monitorKey(monitorIndex) {
        return this._connectors.get(monitorIndex) || `monitor-${monitorIndex}`;
    }

    _layoutFor(monitorIndex) {
        if (monitorIndex !== Main.layoutManager.primaryIndex) {
            const id = (this.monitorLayouts || {})[this._monitorKey(monitorIndex)];
            if (id && this._store.layouts.some(l => l.id === id))
                return this._store.get(id);
        }
        return this._store.get(this.layoutId);
    }

    _setLayoutFor(monitorIndex, id) {
        if (monitorIndex === Main.layoutManager.primaryIndex) {
            this.settings.setValue('layout', id);
        } else {
            const map = Object.assign({}, this.monitorLayouts || {});
            delete map.save;   // helper the settings system attaches to objects
            map[this._monitorKey(monitorIndex)] = id;
            this.settings.setValue('monitor-layouts', map);
        }
    }

    _onMonitorsChanged() {
        this._refreshConnectors();
        // Anything showing was laid out for the old monitor setup.
        if (this._state === 'ours')
            this._finishDrag(false);
        else if (this._state === 'muffin')
            this._resetDrag();
        this._hidePreview();
        if (this._editor) {
            this._editor.close();
            Main.notify(_('Plotter'), _('The monitor setup changed, so the layout editor was closed without saving.'));
        }
    }

    _onLayoutsChanged() {
        const options = {};
        for (const l of this._store.layouts)
            options[l.name] = l.id;
        this.settings.setOptions('layout', options);

        // The chosen layout may have been removed or renamed.
        if (!this._store.layouts.some(l => l.id === this.layoutId) && this._store.layouts.length)
            this.settings.setValue('layout', this._store.layouts[0].id);
    }

    _bindHotkey() {
        Main.keybindingManager.removeHotKey(this._hotkeyName);
        Main.keybindingManager.addHotKey(this._hotkeyName, this.cycleHotkey,
            () => this._cycleLayout());
        Main.keybindingManager.removeHotKey(this._editorHotkeyName);
        Main.keybindingManager.addHotKey(this._editorHotkeyName, this.editorHotkey,
            () => this._openEditor(false));
    }

    // Switch the layout of the monitor under the pointer.
    _cycleLayout() {
        const list = this._store.layouts;
        if (!list.length)
            return;
        const [x, y] = global.get_pointer();
        const monitorIndex = monitorAt(x, y);
        const current = this._layoutFor(monitorIndex);
        const i = list.findIndex(l => current && l.id === current.id);
        // setValue() doesn't fire the bind callback, so show the preview here.
        this._setLayoutFor(monitorIndex, list[(i + 1) % list.length].id);
        this._showPreview(monitorIndex);
    }

    _overlayOptions(extra = {}) {
        return Object.assign({
            showNumbers: this.showNumbers,
            zoneColor: parseColor(this.zoneColor, [40, 44, 52, 0.35]),
            highlightColor: parseColor(this.highlightColor, [53, 132, 228, 0.4]),
        }, extra);
    }

    _showPreview(monitorIndex) {
        this._hidePreview();
        if (monitorIndex === undefined) {
            const [x, y] = global.get_pointer();
            monitorIndex = monitorAt(x, y);
        }
        const layout = this._layoutFor(monitorIndex);
        if (!layout || this._window || this._editor)
            return;
        const title = Main.layoutManager.monitors.length > 1
            ? `${layout.name}\n${this._monitorKey(monitorIndex)}`
            : layout.name;
        this._preview = new ZoneOverlay(computeZones(layout, monitorIndex, this.gap, this.verticalGap),
            monitorIndex, this._overlayOptions({ title }));
        this._previewId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, PREVIEW_MS, () => {
            this._previewId = 0;
            this._hidePreview();
            return GLib.SOURCE_REMOVE;
        });
    }

    _hidePreview() {
        if (this._previewId) {
            GLib.source_remove(this._previewId);
            this._previewId = 0;
        }
        if (this._preview) {
            this._preview.destroy();
            this._preview = null;
        }
    }

    // ---- drag tracking ----
    //
    // A drag starts as a normal Muffin move (state 'muffin'). Muffin has a
    // hard-coded rule that Shift during a move snaps the window to screen and
    // window edges, which fights with our zones. So as soon as Shift is held,
    // Plotter ends Muffin's grab and moves the window itself (state 'ours'),
    // with a pointer grab so no app sees the motion or the release.
    //
    // Safety net: every poll checks that the mouse button is still physically
    // down, so a missed release event can never leave the desktop grabbed.
    // Escape also ends the drag.

    _onGrabBegin(window, op) {
        if (this._state === 'ours')
            return;   // our own end_grab_op() can emit events; ignore
        // Only mouse-driven moves; ignore resizes and keyboard moves.
        if (op !== Meta.GrabOp.MOVING)
            return;
        if (!window || window.get_window_type() !== Meta.WindowType.NORMAL)
            return;

        this._hidePreview();
        this._window = window;
        this._state = 'muffin';
        [this._pressX, this._pressY] = global.get_pointer();
        this._grabStartRect = window.get_frame_rect();
        this._stopPolling();
        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => {
            this._poll();
            return GLib.SOURCE_CONTINUE;
        });
        this._poll();
    }

    _onGrabEnd() {
        // While we own the drag, Muffin's grab-op-end (from our own
        // end_grab_op call) is expected and ignored.
        if (this._state !== 'muffin')
            return;
        this._resetDrag();
    }

    _poll() {
        const [x, y, mods] = global.get_pointer();
        const shift = (mods & Clutter.ModifierType.SHIFT_MASK) !== 0;
        const button = (mods & Clutter.ModifierType.BUTTON1_MASK) !== 0;

        if (this._state === 'muffin') {
            // Shift: zones. A snapped window dragged a little: restore its
            // size, which Muffin can't do mid-move, so we take over either way.
            const moved = Math.hypot(x - this._pressX, y - this._pressY) > RESTORE_DRAG_PX;
            if (shift || (moved && this._restorableSize(this._window, this._grabStartRect)))
                this._takeOver(x, y);
            return;
        }

        if (this._state !== 'ours')
            return;

        if (!button) {   // release we didn't get an event for
            this._finishDrag(true);
            return;
        }

        const ctrl = (mods & Clutter.ModifierType.CONTROL_MASK) !== 0;
        this._window.move_frame(true, x - this._offsetX, y - this._offsetY);
        this._updateOverlay(x, y, shift, ctrl);
    }

    _takeOver(x, y) {
        const window = this._window;

        // Mark the drag as ours *before* ending Muffin's grab, so the
        // grab-op-end it emits is ignored.
        this._state = 'ours';
        global.display.end_grab_op(global.get_current_time());

        // Where the pointer grabbed the window, measured when the drag
        // started: Muffin's window position can lag the pointer mid-drag.
        const start = this._grabStartRect;
        const restore = this._restorableSize(window, start);
        this._forgetSnap(window);
        if (window.get_maximized()) {
            window.unmaximize(Meta.MaximizeFlags.BOTH);
            this._keepPointerOnWindow(start, window.get_frame_rect());
        } else if (restore) {
            // Back to the size it had before Plotter snapped it, keeping the
            // pointer at the same relative spot on the title bar.
            this._keepPointerOnWindow(start, restore);
            window.move_resize_frame(true, x - this._offsetX, y - this._offsetY,
                restore.width, restore.height);
        } else {
            this._offsetX = this._pressX - start.x;
            this._offsetY = this._pressY - start.y;
        }

        // Invisible full-screen actor that receives all pointer/key events.
        this._grabActor = new St.Widget({
            reactive: true,
            can_focus: true,
            x: 0,
            y: 0,
            width: global.stage.width,
            height: global.stage.height,
        });
        Main.uiGroup.add_child(this._grabActor);
        this._grabActor.connect('button-release-event', () => {
            this._finishDrag(true);
            return Clutter.EVENT_STOP;
        });
        this._grabActor.connect('key-press-event', (actor, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape)
                this._finishDrag(false);
            return Clutter.EVENT_STOP;
        });

        if (!Main.pushModal(this._grabActor)) {
            // Couldn't grab the pointer: give up gracefully, window stays put.
            global.logError('Plotter: could not take over the drag (pushModal failed)');
            this._grabActor.destroy();
            this._grabActor = null;
            this._resetDrag();
            return;
        }
        this._grabActor.grab_key_focus();
        this._poll();
    }

    // Pointer offset into a window that changes from size `before` (its
    // rect when the drag started) to `after`: same relative x along the
    // title bar, same distance from the top.
    _keepPointerOnWindow(before, after) {
        const fx = (this._pressX - before.x) / Math.max(1, before.width);
        this._offsetX = Math.min(after.width - 1, Math.max(0, Math.round(after.width * fx)));
        this._offsetY = Math.min(after.height - 1, Math.max(0, this._pressY - before.y));
    }

    // snap: drop into the highlighted zone if Shift is still held.
    _finishDrag(snap) {
        if (this._state !== 'ours')
            return;
        const window = this._window;
        const shift = this._isShiftHeld();
        const target = this._overlay ? this._overlay.targetRect : null;

        this._resetDrag();

        if (snap && shift && target)
            this._snap(window, target);
    }

    _resetDrag() {
        this._stopPolling();
        this._destroyOverlay();
        if (this._grabActor) {
            try {
                Main.popModal(this._grabActor);
            } catch (e) {
                global.logError(`Plotter: popModal failed: ${e}`);
            }
            this._grabActor.destroy();
            this._grabActor = null;
        }
        this._state = 'idle';
        this._window = null;
    }

    _stopPolling() {
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
    }

    _isShiftHeld() {
        const [, , mods] = global.get_pointer();
        return (mods & Clutter.ModifierType.SHIFT_MASK) !== 0;
    }

    // Shift shows the zones. Near the line between zones, all the zones
    // touching that spot light up together (edge spanning). Adding Ctrl spans
    // from the zone where Ctrl was first pressed to the zone under the pointer.
    _updateOverlay(x, y, shift, ctrl) {
        const monitorIndex = monitorAt(x, y);
        const layout = this._layoutFor(monitorIndex);
        if (!layout || !shift) {
            this._destroyOverlay();
            return;
        }

        if (!this._overlay || this._overlay.monitorIndex !== monitorIndex) {
            this._destroyOverlay();
            this._overlay = new ZoneOverlay(computeZones(layout, monitorIndex, this.gap, this.verticalGap),
                monitorIndex, this._overlayOptions());
            // Keep the invisible grab actor on top so it still gets events.
            if (this._grabActor)
                Main.uiGroup.set_child_above_sibling(this._grabActor, null);
        }
        const current = this._overlay.zoneIndexAt(x, y);
        if (current < 0) {
            this._overlay.setActive([]);
            return;
        }
        if (!ctrl) {
            this._spanAnchor = -1;
            const near = this.edgeSpan > 0 ? this._overlay.zonesNear(x, y, this.edgeSpan) : [];
            this._overlay.setActive(near.length > 1
                ? spanZones(this._overlay.zones, near).indices
                : [current]);
            return;
        }
        if (this._spanAnchor < 0)
            this._spanAnchor = current;
        this._overlay.setActive(spanZones(this._overlay.zones, [this._spanAnchor, current]).indices);
    }

    _destroyOverlay() {
        this._spanAnchor = -1;
        if (this._overlay) {
            this._overlay.destroy();
            this._overlay = null;
        }
    }

    // ---- snapping ----

    // The size to restore when `window` is dragged, or null: only for
    // windows Plotter snapped that are still where it put them (not resized,
    // maximized or tiled by the user since).
    // `r` is the window's frame rect when the drag started.
    _restorableSize(window, r) {
        if (!this.restoreSize || !window)
            return null;
        const entry = this._snapped.get(window);
        if (!entry)
            return null;
        const s = entry.snapped;
        const same = Math.abs(r.x - s.x) <= SNAP_TOLERANCE_PX && Math.abs(r.y - s.y) <= SNAP_TOLERANCE_PX &&
            Math.abs(r.width - s.width) <= SNAP_TOLERANCE_PX && Math.abs(r.height - s.height) <= SNAP_TOLERANCE_PX;
        if (!same || window.get_maximized()) {
            this._forgetSnap(window);
            return null;
        }
        return entry.original;
    }

    _forgetSnap(window) {
        const entry = this._snapped.get(window);
        if (entry) {
            window.disconnect(entry.unmanagedId);
            this._snapped.delete(window);
        }
    }

    _rememberSnap(window, original, target) {
        this._forgetSnap(window);
        const entry = {
            original: { width: original.width, height: original.height },
            snapped: target,
            unmanagedId: window.connect('unmanaged', () => this._forgetSnap(window)),
        };
        this._snapped.set(window, entry);
        // Apps with size steps may settle slightly off the zone: record
        // where the window actually ended up.
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, SNAP_SETTLE_MS, () => {
            if (this._snapped.get(window) === entry)
                entry.snapped = window.get_frame_rect();
            return GLib.SOURCE_REMOVE;
        });
    }

    _snap(window, zone) {
        // Size before snapping (after any unmaximize during the drag).
        const original = window.get_frame_rect();
        try {
            if (window.get_maximized())
                window.unmaximize(Meta.MaximizeFlags.BOTH);
            // Undo Cinnamon edge tiling if the drop also triggered it.
            if (window.tile_mode !== undefined && window.tile_mode !== Meta.TileMode.NONE)
                window.tile(Meta.TileMode.NONE, false);
        } catch (e) {
            global.logError(`Plotter: could not untile window: ${e}`);
        }
        window.move_resize_frame(true, zone.x, zone.y, zone.width, zone.height);
        this._rememberSnap(window, original,
            { x: zone.x, y: zone.y, width: zone.width, height: zone.height });
    }
}

let plotter = null;
let extensionMeta = null;

function init(metadata) {
    extensionMeta = metadata;
}

function enable() {
    plotter = new Plotter(extensionMeta);
    plotter.enable();
}

function disable() {
    if (plotter) {
        plotter.disable();
        plotter = null;
    }
}
