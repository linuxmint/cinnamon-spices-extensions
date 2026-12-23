'use strict';

const Meta = imports.gi.Meta;
const Main = imports.ui.main;

const OCCLUDER_TYPES = new Set([
    Meta.WindowType.NORMAL,
    Meta.WindowType.DIALOG,
    Meta.WindowType.MODAL_DIALOG,
    Meta.WindowType.UTILITY,
    Meta.WindowType.DOCK
]);

/**
 * Subtract an occluding horizontal interval [occX, occX2] from a list of intervals.
 */
function subtractInterval(segments, occX, occX2) {
    const out = [];
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        if (occX2 <= seg.x || occX >= seg.x2) {
            out.push(seg);
            continue;
        }
        if (occX > seg.x) {
            out.push({ x: seg.x, x2: occX });
        }
        if (occX2 < seg.x2) {
            out.push({ x: occX2, x2: seg.x2 });
        }
    }
    return out;
}

/**
 * Tracks visible normal windows on the active workspace, computes occluded-free
 * top-edge segments, monitors fullscreen state, and emits invalidation events
 * when windows move, resize, minimize, close, or workspaces switch.
 */
class WindowTracker {
    constructor(onWindowChanged, onWorkspaceChanged) {
        this._onWindowChanged = onWindowChanged;
        this._onWorkspaceChanged = onWorkspaceChanged;

        // Map<Meta.Window, { id: number, rect: object|null, signals: Array<[object, number]> }>
        this._tracked = new Map();
        this._nextFallbackId = 1;

        this._displayWindowCreatedId = 0;
        this._workspaceChangedId = 0;

        this._connectGlobalSignals();
        this._scanExistingWindows();
    }

    _getWindowId(metaWindow) {
        if (typeof metaWindow.get_stable_sequence === 'function') {
            return metaWindow.get_stable_sequence();
        }
        const entry = this._tracked.get(metaWindow);
        if (entry) {
            return entry.id;
        }
        return this._nextFallbackId++;
    }

    _cloneRect(rect) {
        if (!rect) {
            return null;
        }
        return {
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height
        };
    }

    _connectGlobalSignals() {
        this._displayWindowCreatedId = global.display.connect(
            'window-created',
            (_display, metaWindow) => {
                this._trackWindow(metaWindow);
            }
        );

        if (global.workspace_manager) {
            this._workspaceChangedId = global.workspace_manager.connect(
                'active-workspace-changed',
                () => {
                    if (this._onWorkspaceChanged) {
                        this._onWorkspaceChanged();
                    }
                }
            );
        }
    }

    _scanExistingWindows() {
        const actors = global.get_window_actors();
        for (let i = 0; i < actors.length; i++) {
            const metaWindow = actors[i].get_meta_window();
            if (metaWindow) {
                this._trackWindow(metaWindow);
            }
        }
    }

    _trackWindow(metaWindow) {
        if (!metaWindow || this._tracked.has(metaWindow)) {
            return;
        }
        if (metaWindow.get_window_type() !== Meta.WindowType.NORMAL) {
            return;
        }

        const id = (typeof metaWindow.get_stable_sequence === 'function')
            ? metaWindow.get_stable_sequence()
            : this._nextFallbackId++;

        const entry = {
            id,
            rect: this._cloneRect(metaWindow.get_frame_rect()),
            signals: []
        };
        this._tracked.set(metaWindow, entry);

        const notify = (reason) => {
            const current = this._tracked.get(metaWindow);
            if (!current) {
                return;
            }
            const oldRect = current.rect;
            const newRect = reason === 'unmanaged'
                ? null
                : this._cloneRect(metaWindow.get_frame_rect());
            current.rect = newRect;

            if (this._onWindowChanged) {
                this._onWindowChanged(current.id, reason, oldRect, newRect);
            }
        };

        entry.signals.push([
            metaWindow,
            metaWindow.connect('position-changed', () => notify('position-changed'))
        ]);
        entry.signals.push([
            metaWindow,
            metaWindow.connect('size-changed', () => notify('size-changed'))
        ]);
        entry.signals.push([
            metaWindow,
            metaWindow.connect('notify::minimized', () => {
                if (metaWindow.minimized) {
                    notify('minimize');
                }
            })
        ]);
        entry.signals.push([
            metaWindow,
            metaWindow.connect('unmanaged', () => {
                notify('unmanaged');
                this._untrackWindow(metaWindow);
            })
        ]);
    }

    _untrackWindow(metaWindow) {
        const entry = this._tracked.get(metaWindow);
        if (!entry) {
            return;
        }
        for (let i = 0; i < entry.signals.length; i++) {
            const [obj, sigId] = entry.signals[i];
            if (sigId) {
                obj.disconnect(sigId);
            }
        }
        entry.signals.length = 0;
        this._tracked.delete(metaWindow);
    }

    /**
     * Returns visible, un-occluded top-edge segments for normal non-maximized
     * windows on the active workspace, ordered top-to-bottom.
     */
    getWindowSurfaces() {
        const actors = global.get_window_actors();
        const surfaces = [];
        const occluders = [];

        // global.get_window_actors() is stacked bottom -> top; walk top -> bottom
        for (let i = actors.length - 1; i >= 0; i--) {
            const actor = actors[i];
            if (!actor || !actor.visible) {
                continue;
            }
            const metaWindow = actor.get_meta_window();
            if (!metaWindow) {
                continue;
            }
            if (metaWindow.minimized || !metaWindow.showing_on_its_workspace()) {
                continue;
            }
            if (typeof metaWindow.is_override_redirect === 'function' && metaWindow.is_override_redirect()) {
                continue;
            }

            const wtype = metaWindow.get_window_type();
            if (!OCCLUDER_TYPES.has(wtype)) {
                continue;
            }

            const rect = metaWindow.get_frame_rect();
            if (!rect || rect.width <= 0 || rect.height <= 0) {
                continue;
            }

            if (wtype === Meta.WindowType.NORMAL) {
                if (!this._tracked.has(metaWindow)) {
                    this._trackWindow(metaWindow);
                }

                const wmClass = (typeof metaWindow.get_wm_class === 'function' && metaWindow.get_wm_class()) || '';
                const isDesktopHelper = wmClass.toLowerCase().includes('nemo-desktop');
                const isMaximized = metaWindow.get_maximized() === Meta.MaximizeFlags.BOTH;
                const isFullscreen = typeof metaWindow.is_fullscreen === 'function' && metaWindow.is_fullscreen();
                const isSkipTaskbar = typeof metaWindow.is_skip_taskbar === 'function' && metaWindow.is_skip_taskbar();
                const windowId = this._getWindowId(metaWindow);

                if (!isDesktopHelper && !isMaximized && !isFullscreen && !isSkipTaskbar && rect.y > 4 && rect.width >= 40) {
                    let segments = [{ x: rect.x, x2: rect.x + rect.width }];

                    for (let j = 0; j < occluders.length; j++) {
                        const occ = occluders[j];
                        if (occ.y <= rect.y + 4 && (occ.y + occ.height) >= rect.y - 2) {
                            segments = subtractInterval(segments, occ.x, occ.x + occ.width);
                            if (segments.length === 0) {
                                break;
                            }
                        }
                    }

                    if (segments.length > 0) {
                        for (let s = 0; s < segments.length; s++) {
                            const seg = segments[s];
                            if (seg.x2 - seg.x >= 16) {
                                surfaces.push({
                                    id: windowId,
                                    x: seg.x,
                                    x2: seg.x2,
                                    y: rect.y,
                                    fullX: rect.x,
                                    fullWidth: rect.width
                                });
                            }
                        }
                    }
                }
            }

            occluders.push(rect);
        }

        return surfaces;
    }

    /**
     * Returns bottom-edge bounds for each monitor so particles land accurately
     * on mismatched multi-monitor geometries.
     */
    getBottomBounds() {
        const monitors = Main.layoutManager.monitors || [];
        if (monitors.length === 0) {
            return [{
                x: 0,
                x2: Math.max(1, global.screen_width),
                y: Math.max(1, global.screen_height)
            }];
        }

        const bounds = [];
        for (let i = 0; i < monitors.length; i++) {
            const m = monitors[i];
            bounds.push({
                x: m.x,
                x2: m.x + m.width,
                y: m.y + m.height
            });
        }
        return bounds;
    }

    /**
     * Returns true when the currently focused window is fullscreen on the active workspace.
     */
    isFullscreenFocused() {
        const fw = global.display.focus_window;
        if (!fw || fw.minimized) {
            return false;
        }
        if (typeof fw.showing_on_its_workspace === 'function' && !fw.showing_on_its_workspace()) {
            return false;
        }
        return typeof fw.is_fullscreen === 'function' && fw.is_fullscreen();
    }

    destroy() {
        if (this._displayWindowCreatedId) {
            global.display.disconnect(this._displayWindowCreatedId);
            this._displayWindowCreatedId = 0;
        }

        if (this._workspaceChangedId && global.workspace_manager) {
            global.workspace_manager.disconnect(this._workspaceChangedId);
            this._workspaceChangedId = 0;
        }

        for (const metaWindow of Array.from(this._tracked.keys())) {
            this._untrackWindow(metaWindow);
        }
        this._tracked.clear();
    }
}

module.exports = { WindowTracker, subtractInterval };
