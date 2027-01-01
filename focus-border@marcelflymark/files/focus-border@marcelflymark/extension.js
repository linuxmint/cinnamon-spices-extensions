const Meta = imports.gi.Meta;
const St = imports.gi.St;
const Settings = imports.ui.settings;

const UUID = 'focus-border@marcelflymark';

const _windows = new Map();
let _settings = null;
let _mapId = 0;
let _focusId = 0;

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

function _updateGeometry(entry) {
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

        for (const id of entry.windowSignals)
                entry.window.disconnect(id);

        if (!actorIsDestroying) {
                if (entry.destroyId)
                        actor.disconnect(entry.destroyId);

                entry.border.destroy();
        }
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
                windowSignals: [],
                destroyId: 0
        };

        _windows.set(actor, entry);

        try {
                // Parenting keeps the border with its window through stacking,
                // minimizing, workspace changes and window animations.
                actor.add_child(border);
                actor.set_child_above_sibling(border, null);

                entry.destroyId = actor.connect('destroy', () => {
                        _remove(actor, true);
                });

                for (const signal of ['position-changed', 'size-changed', 'notify::fullscreen']) {
                        entry.windowSignals.push(window.connect(signal, () => {
                                _updateGeometry(entry);
                        }));
                }

                _updateAppearance(entry);
        } catch (error) {
                _remove(actor, false);
                global.logError(error, UUID);
        }
}

function init() {
}

function enable() {
        if (_mapId)
                return;

        const settings = new Settings.ExtensionSettings({}, UUID);
        if (!settings.isReady)
                throw new Error('Unable to load settings for ' + UUID);

        _settings = settings;
        try {
                _settings.connect('settings-changed', _refreshBorders);
                _mapId = global.window_manager.connect('map', (manager, actor) => {
                        _add(actor);
                });
                _focusId = global.display.connect('notify::focus-window', _refreshBorders);

                for (const actor of global.get_window_actors())
                        _add(actor);
        } catch (error) {
                disable();
                throw error;
        }
}

function disable() {
        if (_mapId) {
                global.window_manager.disconnect(_mapId);
                _mapId = 0;
        }

        if (_focusId) {
                global.display.disconnect(_focusId);
                _focusId = 0;
        }

        for (const actor of Array.from(_windows.keys()))
                _remove(actor, false);

        if (_settings) {
                _settings.finalize();
                _settings = null;
        }
}
