const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Main = imports.ui.main;
const Panel = imports.ui.panel;
const Extension = imports.ui.extension;
const AppletManager = imports.ui.appletManager;
const Settings = imports.ui.settings;
const { SignalManager } = imports.misc.signalManager;

const SYNC_DELAY = 500;
const RETRY_DELAY = 2000;
const MAX_RETRIES = 5;

// Lists of "panel id:value"
const PANEL_KEYS = ["panels-height", "panels-autohide", "panels-show-delay", "panels-hide-delay"];
// JSON lists of { panelId, left, center, right }
const ZONE_KEYS = ["panel-zone-icon-sizes", "panel-zone-symbolic-icon-sizes", "panel-zone-text-sizes"];

// Settings that belong to one monitor
const NOT_COPIED = {
    "window-list@cinnamon.org": ["last-window-order"]
};

const WINDOW_LIST = "grouped-window-list@cinnamon.org";

let instance = null;

function same(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
}

function readPanels() {
    return Panel.getPanelsEnabledList().map(line => {
        const [id, monitor, position] = line.split(":");
        return { id: parseInt(id), monitor: parseInt(monitor), position };
    });
}

// Panel.setPanelsEnabledList() of Cinnamon 6.6 moves the panels of monitors that aren't connected to
// the first monitor, so only the others are converted here.
function writePanels(panels) {
    const convert = Panel.convertSettingsLMonToXMon || (lines => lines);
    global.settings.set_strv("panels-enabled", panels.flatMap(p => {
        const line = `${p.id}:${p.monitor}:${p.position}`;
        return p.monitor < global.display.get_n_monitors() ? convert([line]) : [line];
    }));
}

function readApplets() {
    return global.settings.get_strv("enabled-applets").map(line => {
        const [panel, zone, order, uuid, id, ...rest] = line.split(":");
        return { panelId: parseInt(panel.replace("panel", "")), zone, order, uuid, id, rest };
    });
}

function writeApplets(applets) {
    global.settings.set_strv("enabled-applets", applets.map(a =>
        [`panel${a.panelId}`, a.zone, a.order, a.uuid, a.id, ...a.rest].join(":")));
}

function appletSettings(uuid, id) {
    const all = Main.settingsManager.uuids[uuid];
    return (all && all[id]) || null;
}

// Newer Cinnamon saves settings a moment later, but an applet that starts now reads the file.
function saveNow(settings) {
    if (!(settings._saveTimeoutId > 0))
        return;
    GLib.source_remove(settings._saveTimeoutId);
    settings._saveTimeoutId = 0;
    GLib.file_set_contents(settings.file.get_path(), JSON.stringify(settings.settingsData, null, 4));
}

/* The state that is kept between sessions:
 *
 * copies: { panel id: { source: panel id, monitor, position, applets: { applet id: id of its copy } } }
 * skipped: ["monitor:position"] of the copies that the user removed
 */
class PanelCopier {
    constructor(uuid) {
        this._signals = new SignalManager(null);
        this._fileMonitors = new Map();
        this._timeoutId = 0;
        this._retries = 0;

        this.settings = new Settings.ExtensionSettings(this, uuid);
        this.settings.bind("active", "active", this._onActiveChanged);

        const { copies = {}, skipped = [] } = this.settings.getValue("state") || {};
        this._copies = JSON.parse(JSON.stringify(copies));
        this._skipped = [...skipped];
        this._forgetReplacedPanels();

        for (const key of ["panels-enabled", "enabled-applets", ...PANEL_KEYS, ...ZONE_KEYS])
            this._signals.connect(global.settings, `changed::${key}`, () => this._queueSync());
        this._signals.connect(Main.layoutManager, "monitors-changed", () => this._queueSync());

        this._queueSync();
    }

    destroy() {
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;
        this._signals.disconnectAllSignals();
        this._watchFiles(new Map());
        this.settings.finalize();
    }

    removeCopies() {
        this.settings.setValue("active", false);
        const ids = Object.keys(this._copies).map(Number);
        const sources = Object.values(this._copies).map(copy => copy.source);
        this._copies = {};
        this._skipped = [];
        this._saveState();
        ids.forEach(id => this._removePanel(id));
        this._restoreShortcuts(sources);
    }

    _onActiveChanged() {
        this._skipped = [];
        this._saveState();
        this._queueSync();
    }

    _saveState() {
        const state = { copies: this._copies, skipped: this._skipped };
        if (!same(state, this.settings.getValue("state")))
            this.settings.setValue("state", JSON.parse(JSON.stringify(state)));
    }

    // Panel ids are used again after a panel is removed, applet ids are not. A panel without any of
    // the applets that were put on it was made by the user while the extension was off.
    _forgetReplacedPanels() {
        const panels = readPanels();
        const applets = readApplets();
        for (const id of Object.keys(this._copies).map(Number)) {
            const panel = panels.find(p => p.id === id);
            const ours = Object.values(this._copies[id].applets);
            const found = applets.filter(a => a.panelId === id).map(a => a.id);
            const connected = panel && panel.monitor < global.display.get_n_monitors();
            const replaced = ours.length > 0 ? !ours.some(a => found.includes(a)) : found.length > 0;
            if (!panel || (connected && replaced))
                delete this._copies[id];
        }
    }

    _queueSync(delay = SYNC_DELAY) {
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._timeoutId = 0;
            this._sync();
            return GLib.SOURCE_REMOVE;
        });
    }

    _sync() {
        if (!this.active) {
            this._watchFiles(new Map());
            return;
        }
        if (!AppletManager.appletsLoaded) {
            this._queueSync();
            return;
        }

        const panels = readPanels();
        this._forgetRemovedCopies(panels);

        const sources = this._findSources(panels);
        if (sources.length === 0) {
            this._saveState();
            return;
        }

        this._updatePanels(panels, sources).forEach(id => this._removePanel(id));
        const { applets, nextId, reload, missing } = this._updateApplets();

        // Panels need their sizes when they are added. Applets need their panel, in Cinnamon 6.6 they
        // get the wrong icon size if the panel is added after them.
        this._saveState();
        this._copyPanelValues();
        if (!same(panels, readPanels()))
            writePanels(panels);
        if (nextId !== global.settings.get_int("next-applet-id"))
            global.settings.set_int("next-applet-id", nextId);
        if (!same(applets, readApplets()))
            writeApplets(applets);
        reload.forEach(applet => this._reloadApplet(applet));
        this._restoreShortcuts(sources.map(p => p.id));

        this._watchSources();

        // An applet that was just added may still be loading.
        if (missing && this._retries < MAX_RETRIES) {
            this._retries++;
            this._queueSync(RETRY_DELAY);
        } else if (!missing) {
            this._retries = 0;
        }
    }

    _forgetRemovedCopies(panels) {
        for (const id of Object.keys(this._copies).map(Number)) {
            const copy = this._copies[id];
            const panel = panels.find(p => p.id === id);
            if (panel) {
                copy.monitor = panel.monitor;
                continue;
            }
            // Don't bring back a panel that the user removed.
            if (panels.some(p => p.id === copy.source))
                this._skipped.push(`${copy.monitor}:${copy.position}`);
            this._removeApplets(id);
            delete this._copies[id];
        }
    }

    // The panels to copy: those on the main monitor. Once there are copies their sources decide, so
    // that nothing is swapped when another monitor becomes the main one.
    _findSources(panels) {
        const own = panels.filter(p => !(p.id in this._copies));
        const copied = Object.values(this._copies).map(copy => copy.source);
        const primary = Main.layoutManager.primaryIndex;
        const first = own.find(p => copied.includes(p.id)) || own.find(p => p.monitor === primary) || own[0];
        if (!first || first.monitor >= global.display.get_n_monitors())
            return [];
        return own.filter(p => p.monitor === first.monitor);
    }

    // Changes the list of panels and returns the ids of the copies that have to go.
    _updatePanels(panels, sources) {
        const removed = [];
        const taken = (monitor, position, except) =>
            panels.some(p => p.id !== except && p.monitor === monitor && p.position === position);

        for (const id of Object.keys(this._copies).map(Number)) {
            const copy = this._copies[id];
            const source = sources.find(p => p.id === copy.source);
            const panel = panels.find(p => p.id === id);
            if (!source || taken(panel.monitor, source.position, id)) {
                panels.splice(panels.indexOf(panel), 1);
                delete this._copies[id];
                removed.push(id);
            } else {
                panel.position = copy.position = source.position;
            }
        }

        for (let monitor = 0; monitor < global.display.get_n_monitors(); monitor++) {
            for (const { id: source, position } of sources) {
                if (taken(monitor, position) || this._skipped.includes(`${monitor}:${position}`))
                    continue;
                const id = this._freePanelId(panels);
                panels.push({ id, monitor, position });
                this._copies[id] = { source, monitor, position, applets: {} };
            }
        }

        return removed;
    }

    // Applets stay in the settings after their panel is removed, so those ids aren't free either.
    _freePanelId(panels) {
        const used = [...panels.map(p => p.id), ...readApplets().map(a => a.panelId)];
        let id = 1;
        while (used.includes(id))
            id++;
        return id;
    }

    // Works out the applets of all copies. Applets that the user added to a copy are left alone.
    _updateApplets() {
        let applets = readApplets();
        let nextId = global.settings.get_int("next-applet-id");
        const reload = [];
        let missing = false;

        for (const [panelId, { source, applets: ids }] of Object.entries(this._copies)) {
            const originals = applets.filter(a => a.panelId === source);

            for (const [originalId, copyId] of Object.entries(ids)) {
                const copy = applets.find(a => a.id === copyId);
                if (copy && copy.panelId !== Number(panelId)) {
                    // The user moved it to another panel, so it is theirs now.
                    delete ids[originalId];
                } else if (!originals.some(a => a.id === originalId)) {
                    applets = applets.filter(a => a !== copy);
                    delete ids[originalId];
                }
            }

            for (const original of originals) {
                const { uuid } = original;
                const isNew = !(original.id in ids);
                if (isNew) {
                    if (!Extension.getExtension(uuid)) {
                        missing = true;
                        continue;
                    }
                    const max = Extension.get_max_instances(uuid, Extension.Type.APPLET);
                    if (max !== -1 && applets.filter(a => a.uuid === uuid).length >= max)
                        continue;
                    ids[original.id] = String(nextId++);
                }

                const wanted = { ...original, panelId: Number(panelId), id: ids[original.id] };
                const index = applets.findIndex(a => a.id === wanted.id);
                if (index === -1)
                    applets.push(wanted);
                else
                    applets[index] = wanted;

                if (this._copySettings(uuid, original.id, wanted.id) && !isNew)
                    reload.push(wanted);
            }
        }

        return { applets, nextId, reload, missing };
    }

    // Returns true if a setting was changed that the applet should be reloaded for. Other applets than
    // Cinnamon's own often save their state in generic settings, that is no reason to reload them.
    _copySettings(uuid, fromId, toId) {
        const from = appletSettings(uuid, fromId);
        if (!from || !from.isReady)
            return false;

        // An applet that isn't running yet finds these settings when it starts.
        const running = appletSettings(uuid, toId);
        const to = running || new Settings.AppletSettings({}, uuid, toId);
        let changed = false;
        if (to.isReady) {
            for (const [key, { type, value }] of Object.entries(from.settingsData)) {
                if (value === undefined || !to.settingsData[key] || (NOT_COPIED[uuid] || []).includes(key))
                    continue;
                if (!same(value, to.settingsData[key].value)) {
                    to.setValue(key, JSON.parse(JSON.stringify(value)));
                    changed = changed || type !== "generic" || uuid.endsWith("@cinnamon.org");
                }
            }
        }
        saveNow(to);
        if (!running)
            to.finalize();
        return changed;
    }

    // Not every applet follows its settings while it runs.
    _reloadApplet({ uuid, id }) {
        const definition = AppletManager.getAppletDefinition({ uuid, applet_id: id });
        if (!definition || !definition.applet)
            return;
        AppletManager.removeAppletFromPanels(definition, false, true);
        AppletManager.addAppletToPanels(Extension.getExtension(uuid), definition);
    }

    // Super+1 and the other shortcuts of the window list belong to the one that started last, and they
    // are gone when any window list stops. This gives them back to the one on the main monitor.
    _restoreShortcuts(sources) {
        const original = readApplets().find(a => a.uuid === WINDOW_LIST && sources.includes(a.panelId));
        const definition = original &&
            AppletManager.getAppletDefinition({ uuid: WINDOW_LIST, applet_id: original.id });
        if (definition && definition.applet)
            definition.applet.bindAppKeys();
    }

    _copyPanelValues() {
        const copies = Object.entries(this._copies).map(([id, copy]) => [Number(id), copy.source]);

        for (const key of PANEL_KEYS) {
            const values = global.settings.get_strv(key);
            const updated = [...values];
            for (const [id, source] of copies) {
                const value = values.find(v => v.startsWith(`${source}:`));
                if (!value)
                    continue;
                const line = `${id}:${value.slice(value.indexOf(":") + 1)}`;
                const index = updated.findIndex(v => v.startsWith(`${id}:`));
                if (index === -1)
                    updated.push(line);
                else
                    updated[index] = line;
            }
            if (!same(values, updated))
                global.settings.set_strv(key, updated);
        }

        for (const key of ZONE_KEYS) {
            const values = JSON.parse(global.settings.get_string(key));
            const updated = [...values];
            for (const [id, source] of copies) {
                const value = values.find(v => v.panelId === source);
                if (!value)
                    continue;
                const index = updated.findIndex(v => v.panelId === id);
                if (index === -1)
                    updated.push({ ...value, panelId: id });
                else
                    updated[index] = { ...value, panelId: id };
            }
            if (!same(values, updated))
                global.settings.set_string(key, JSON.stringify(updated));
        }
    }

    _removePanel(id) {
        this._removeApplets(id);
        // Like PanelManager.removePanel(), see writePanels()
        if (Main.panelManager.panels[id])
            Main.panelManager.panelCount--;
        writePanels(readPanels().filter(p => p.id !== id));
    }

    _removeApplets(panelId) {
        const applets = readApplets();
        const left = applets.filter(a => a.panelId !== panelId);
        if (!same(applets, left))
            writeApplets(left);
    }

    // Applets can change their own settings without a signal, for example when an app is pinned.
    _watchSources() {
        const sources = Object.values(this._copies).map(copy => copy.source);
        const files = new Map();
        for (const { panelId, uuid, id } of readApplets()) {
            const settings = sources.includes(panelId) && appletSettings(uuid, id);
            if (settings && settings.file)
                files.set(settings.file.get_path(), settings.file);
        }
        this._watchFiles(files);
    }

    _watchFiles(files) {
        for (const [path, monitor] of this._fileMonitors) {
            if (!files.has(path)) {
                monitor.cancel();
                this._fileMonitors.delete(path);
            }
        }
        for (const [path, file] of files) {
            if (!this._fileMonitors.has(path)) {
                const monitor = file.monitor_file(Gio.FileMonitorFlags.NONE, null);
                monitor.connect("changed", () => this._queueSync());
                this._fileMonitors.set(path, monitor);
            }
        }
    }
}

let uuid = null;

function init(metadata) {
    uuid = metadata.uuid;
}

function enable() {
    instance = new PanelCopier(uuid);
    return { removeCopies: () => instance.removeCopies() };
}

function disable() {
    instance.destroy();
    instance = null;
}
