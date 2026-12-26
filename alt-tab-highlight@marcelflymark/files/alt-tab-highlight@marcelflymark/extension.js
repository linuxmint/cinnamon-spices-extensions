// SPDX-License-Identifier: GPL-2.0-or-later
const St = imports.gi.St;
const Main = imports.ui.main;
const Settings = imports.ui.settings;
const Classic = imports.ui.appSwitcher.classicSwitcher;

let running = null;

function init() {}

function clearBorders(state) {
        for (const widget of state.widgets.splice(0))
                widget.destroy();
}

function finish(state, owner) {
        if (state.owner !== owner)
                return;

        state.owner = null;
        state.start = null;
        clearBorders(state);
}

function outline(state, window, key, width) {
        if (!window || !window.get_compositor_private())
                return;

        const frame = window.get_frame_rect();
        if (frame.width <= 0 || frame.height <= 0)
                return;

        const color = state.settings.getValue(key);
        const widget = new St.Widget({
                reactive: false,
                style: 'border: ' + width + 'px solid ' + color + ';'
        });
        state.widgets.push(widget);
        widget.set_position(frame.x, frame.y);
        widget.set_size(frame.width, frame.height);
        Main.uiGroup.add_actor(widget);
        Main.uiGroup.set_child_above_sibling(widget, null);
}

function draw(state, owner, selected) {
        clearBorders(state);
        if (state.owner !== owner) {
                state.owner = owner;
                state.start = global.display.focus_window;
        }

        if (!selected)
                return;

        const width = Math.min(60, Math.max(1, Math.round(state.settings.getValue('width')) || 25));
        if (state.start !== selected && owner._windows.includes(state.start))
                outline(state, state.start, 'inactive', width);

        outline(state, selected, 'active', width);
}

// Retain the previous implementation, including other extensions' wrappers.
// If a later wrapper still calls ours after disable(), just delegate.
function wrap(state, name, handler) {
        const proto = Classic.ClassicSwitcher.prototype;
        const previous = proto[name];
        if (typeof previous !== 'function')
                throw new Error('Unsupported ClassicSwitcher method: ' + name);

        const wrapper = function(...args) {
                if (running !== state)
                        return previous.apply(this, args);

                return handler(this, previous, args);
        };
        proto[name] = wrapper;
        state.undo.push(() => {
                if (proto[name] === wrapper)
                        proto[name] = previous;
        });
}

function enable() {
        if (running)
                return;

        const state = {
                owner: null, start: null, widgets: [], undo: [],
                settings: new Settings.ExtensionSettings({}, 'alt-tab-highlight@marcelflymark')
        };
        running = state;

        try {
                const proto = Classic.ClassicSwitcher.prototype;
                // Only suppress the paired helpers of the previous local patch.
                if (['_showFocusedWindowCover', '_hideFocusedWindowCover',
                     '_showWindowOutline', '_hideWindowOutline'].every(
                        name => typeof proto[name] === 'function')) {
                        wrap(state, '_showFocusedWindowCover', () => {});
                        wrap(state, '_showWindowOutline', () => {});
                }

                wrap(state, '_setCurrentWindow', (owner, previous, args) => {
                        const result = previous.apply(owner, args);
                        try {
                                if (running === state && !owner.isGestureDriven())
                                        draw(state, owner, args[0]);
                        } catch (error) {
                                finish(state, owner);
                                global.logError(error);
                        }
                        return result;
                });

                for (const name of ['_hide', '_onDestroy']) {
                        wrap(state, name, (owner, previous, args) => {
                                try {
                                        finish(state, owner);
                                } catch (error) {
                                        global.logError(error);
                                }
                                return previous.apply(owner, args);
                        });
                }
        } catch (error) {
                disable();
                throw error;
        }
}

function disable() {
        const state = running;
        if (!state)
                return;

        running = null;
        for (const undo of state.undo.splice(0).reverse())
                undo();

        finish(state, state.owner);
        state.settings.finalize();
        state.settings = null;
}
