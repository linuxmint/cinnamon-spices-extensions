const Cairo = imports.cairo;
const Clutter = imports.gi.Clutter;
const GLib = imports.gi.GLib;
const Meta = imports.gi.Meta;
const St = imports.gi.St;
const Main = imports.ui.main;
const Settings = imports.ui.settings;
const { SignalManager } = imports.misc.signalManager;

const _signals = new SignalManager();
const _windows = new Map();
let _uuid;
let _settings = null;
let _updateId = 0;
let _cursorOwner = null;

function _isApplicationWindow(window) {
        const type = window.get_window_type();

        return type === Meta.WindowType.NORMAL ||
               type === Meta.WindowType.DIALOG ||
               type === Meta.WindowType.MODAL_DIALOG ||
               type === Meta.WindowType.UTILITY;
}

function _updateAppearance(entry) {
        const state = entry.window === global.display.focus_window ? 'focused' : 'unfocused';
        const width = _settings.getValue(state + '-width');
        const color = _settings.getValue(state + '-color');

        if (entry.width === width && entry.color === color)
                return;

        entry.width = width;
        entry.color = color;
        entry.border.set_style('border: ' + width + 'px solid ' + color + ';');
        _updateGeometry(entry);
}

function _refreshBorders() {
        for (const entry of _windows.values())
                _updateAppearance(entry);
}

function _direction(window, event) {
        const [x, y] = event.get_coords();
        const frame = window.get_frame_rect();
        const vertical = y < frame.y ? 'N' : y >= frame.y + frame.height ? 'S' : '';
        const horizontal = x < frame.x ? 'W' : x >= frame.x + frame.width ? 'E' : '';
        return vertical + horizontal;
}

function _clearCursor(handle) {
        if (_cursorOwner === handle) {
                _cursorOwner = null;
                global.unset_cursor();
        }
}

function _createHandle(window) {
        const handle = new Clutter.Actor({ reactive: true });

        const updateCursor = (actor, event) => {
                if (global.display.get_grab_op() !== Meta.GrabOp.NONE)
                        return Clutter.EVENT_PROPAGATE;

                const direction = _direction(window, event);
                if (direction && window.allows_resize()) {
                        global.display.set_cursor(Meta.Cursor[direction + '_RESIZE']);
                        _cursorOwner = actor;
                } else {
                        _clearCursor(actor);
                }
                return Clutter.EVENT_PROPAGATE;
        };
        handle.connect('enter-event', updateCursor);
        handle.connect('motion-event', updateCursor);
        handle.connect('leave-event', actor => {
                _clearCursor(actor);
                return Clutter.EVENT_PROPAGATE;
        });
        handle.connect('button-press-event', (actor, event) => {
                if (event.get_button() !== Clutter.BUTTON_PRIMARY ||
                    global.display.get_grab_op() !== Meta.GrabOp.NONE)
                        return Clutter.EVENT_PROPAGATE;

                // Activation can immediately change the border width, even to zero.
                const direction = _direction(window, event);
                if (!direction)
                        return Clutter.EVENT_PROPAGATE;

                const time = event.get_time();
                _clearCursor(actor);
                window.activate(time);
                window.raise();
                if (window.allows_resize()) {
                        const [x, y] = event.get_coords();
                        // Muffin handles motion, size constraints and button release.
                        global.display.begin_grab_op(window, Meta.GrabOp['RESIZING_' + direction],
                                false, true, event.get_button(), event.get_state(), time,
                                Math.floor(x), Math.floor(y));
                }
                return Clutter.EVENT_STOP;
        });

        // Register with Cinnamon's X11 input region, below panels and switchers.
        Main.layoutManager.addChrome(handle);
        Main.uiGroup.set_child_above_sibling(handle, global.window_group);
        return handle;
}

function _setHandles(entry, region) {
        const handles = entry.handles;
        const count = region ? region.numRectangles() : 0;
        while (handles.length > count) {
                const handle = handles.pop();
                _clearCursor(handle);
                Main.layoutManager.removeChrome(handle);
                handle.destroy();
        }
        for (let i = 0; i < count; i++) {
                if (!handles[i])
                        handles.push(_createHandle(entry.window));
                const rect = region.getRectangle(i);
                handles[i].set_position(rect.x, rect.y);
                handles[i].set_size(rect.width, rect.height);
        }
}

function _updateHandles() {
        _updateId = 0;
        // Muffin owns pointer events during a move or resize. Rebuild the
        // input region once at grab-op-end instead of on every motion.
        if (global.display.get_grab_op() !== Meta.GrabOp.NONE)
                return GLib.SOURCE_REMOVE;

        const covered = new Cairo.Region();
        const regions = new Map();
        const workspace = global.workspace_manager.get_active_workspace();

        // Walk from front to back. Never claim the inside of a window or
        // the part of a lower border covered by a higher window or its border.
        for (const actor of global.get_window_actors().reverse()) {
                if (!actor.mapped || actor.is_destroyed())
                        continue;
                const window = actor.get_meta_window();
                if (!window || !window.located_on_workspace(workspace) ||
                    !window.showing_on_its_workspace())
                        continue;

                const frame = window.get_frame_rect();
                covered.unionRectangle(frame);
                const entry = _windows.get(actor);
                if (!entry || !entry.border.visible)
                        continue;

                const m = entry.margin;
                const region = new Cairo.Region();
                region.unionRectangle({
                        x: frame.x - m, y: frame.y - m,
                        width: frame.width + 2 * m, height: frame.height + 2 * m
                });
                region.subtract(covered);
                covered.union(region);
                regions.set(entry, region);
        }
        for (const entry of _windows.values())
                _setHandles(entry, regions.get(entry));
        return GLib.SOURCE_REMOVE;
}

function _queueHandles() {
        if (_settings && !_updateId)
                _updateId = Meta.later_add(Meta.LaterType.BEFORE_REDRAW, _updateHandles);
}

function _updateGeometry(entry) {
        _queueHandles();
        const window = entry.window;
        const frame = window.get_frame_rect();
        const buffer = window.get_buffer_rect();

        if (entry.width === 0 || window.is_fullscreen() || frame.width <= 0 || frame.height <= 0) {
                entry.border.hide();
                return;
        }

        // Frame and buffer coordinates are both in screen coordinates.
        // Convert the frame to coordinates relative to the window actor.
        // The CSS border occupies the inside of its own widget. Enlarge
        // that widget around the window frame so the contents stay clear.
        const margin = Math.ceil(entry.width * (global.ui_scale || 1));
        entry.margin = margin;

        entry.border.set_position(frame.x - buffer.x - margin,
                                  frame.y - buffer.y - margin);
        entry.border.set_size(frame.width + 2 * margin,
                              frame.height + 2 * margin);
        entry.border.show();
}

function _remove(actor, actorIsDestroying) {
        const entry = _windows.get(actor);

        if (!entry)
                return;

        _windows.delete(actor);

        entry.signals.disconnectAllSignals();
        _setHandles(entry, null);
        _queueHandles();

        if (!actorIsDestroying)
                entry.border.destroy();
}

function _add(actor) {
        if (!actor || _windows.has(actor))
                return;

        const window = actor.get_meta_window();

        if (!window || !_isApplicationWindow(window))
                return;

        const border = new St.Widget({
                reactive: false,
                visible: false
        });

        const entry = {
                window: window,
                border: border,
                signals: new SignalManager(),
                handles: []
        };

        _windows.set(actor, entry);

        try {
                // Parenting keeps the border with its window through stacking,
                // minimizing, workspace changes and window animations.
                actor.add_child(border);
                actor.set_child_above_sibling(border, null);

                entry.signals.connect(actor, 'destroy', () => {
                        _remove(actor, true);
                });

                entry.signals.connect(actor, 'notify::mapped', _queueHandles);
                entry.signals.connect(window, 'unmanaged', () => _remove(actor, false));
                entry.signals.connect(window, 'notify::minimized', _queueHandles);
                entry.signals.connect(window, 'workspace-changed', _queueHandles);
                for (const signal of ['position-changed', 'size-changed', 'notify::fullscreen']) {
                        entry.signals.connect(window, signal, () => {
                                _updateGeometry(entry);
                        });
                }

                _updateAppearance(entry);
        } catch (error) {
                _remove(actor, false);
                global.logError(error, _uuid);
        }
}

function init(metadata) {
        _uuid = metadata.uuid;
}

function enable() {
        if (_settings)
                return;

        const settings = new Settings.ExtensionSettings({}, _uuid);
        if (!settings.isReady)
                throw new Error('Unable to load settings for ' + _uuid);

        _settings = settings;
        try {
                _settings.connect('settings-changed', _refreshBorders);
                _signals.connect(global.window_manager, 'map', (manager, actor) => {
                        _add(actor);
                });
                _signals.connect(global.display, 'notify::focus-window', _refreshBorders);
                _signals.connect(global.display, 'restacked', _queueHandles);
                _signals.connect(global.display, 'grab-op-end', _queueHandles);
                _signals.connect(global.window_manager, 'switch-workspace', _queueHandles);
                _signals.connect(Main.layoutManager, 'monitors-changed', () => {
                        for (const entry of _windows.values())
                                _updateGeometry(entry);
                });

                for (const actor of global.get_window_actors())
                        _add(actor);
        } catch (error) {
                disable();
                throw error;
        }
}

function disable() {
        _signals.disconnectAllSignals();
        if (_updateId) {
                Meta.later_remove(_updateId);
                _updateId = 0;
        }
        if (_settings) {
                _settings.finalize();
                _settings = null;
        }
        for (const actor of Array.from(_windows.keys()))
                _remove(actor, false);
}
