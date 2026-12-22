'use strict';

const St = imports.gi.St;
const GLib = imports.gi.GLib;
const Cairo = imports.cairo;
const Main = imports.ui.main;
const Settings = imports.ui.settings;

const { WindowTracker } = require('./windowTracker');
const { WinterRenderer } = require('./seasons/winter');
const { SpringRenderer } = require('./seasons/spring');
const { SummerRenderer } = require('./seasons/summer');
const { FallRenderer } = require('./seasons/fall');

const UUID = 'seasonal-overlay@ianinit';

function getSeasonForDate(date) {
    const month = date.getMonth(); // 0=Jan .. 11=Dec
    if (month === 11 || month === 0 || month === 1) {
        return 'winter';
    }
    if (month >= 2 && month <= 4) {
        return 'spring';
    }
    if (month >= 5 && month <= 7) {
        return 'summer';
    }
    return 'fall';
}

let overlayInstance = null;

class SeasonalOverlay {
    constructor(uuid) {
        this.uuid = uuid;
        this.settings = null;
        this.actor = null;
        this.renderer = null;
        this.windowTracker = null;

        this._timerId = 0;
        this._repaintId = 0;
        this._monitorsChangedId = 0;
        this._lastFrameTimeUs = 0;
        this._lastSeasonCheckMs = 0;
        this._activeSeason = null;
        this._enabled = false;
        this._paused = false;

        // Bound settings values
        this.mode = 'auto';
        this.opacity = 50;
        this.density = 45;
        this.fps = 30;
        this.windowInteraction = true;
        this.accumulation = 50;
        this.pauseOnFullscreen = true;
    }

    enable() {
        if (this._enabled) {
            return;
        }
        this._enabled = true;

        this._bindSettings();
        this._createOverlayActor();
        this._connectLayoutSignals();
        this.windowTracker = new WindowTracker(
            this._onWindowChanged.bind(this),
            this._onWorkspaceChanged.bind(this)
        );
        this._rebuildRenderer();
        this._restartLoop();

        global.log(`[${this.uuid}] Enabled (mode=${this.mode}, fps=${this.fps})`);
    }

    disable() {
        if (!this._enabled) {
            return;
        }
        this._enabled = false;

        this._stopLoop();

        if (this.windowTracker) {
            this.windowTracker.destroy();
            this.windowTracker = null;
        }

        if (this._monitorsChangedId) {
            Main.layoutManager.disconnect(this._monitorsChangedId);
            this._monitorsChangedId = 0;
        }

        if (this.actor) {
            if (this._repaintId) {
                this.actor.disconnect(this._repaintId);
                this._repaintId = 0;
            }
            if (this.actor.get_parent()) {
                this.actor.get_parent().remove_child(this.actor);
            }
            this.actor.destroy();
            this.actor = null;
        }

        if (this.renderer) {
            this.renderer.clear();
            this.renderer = null;
        }

        if (this.settings) {
            this.settings.finalize();
            this.settings = null;
        }

        global.log(`[${this.uuid}] Disabled`);
    }

    _bindSettings() {
        this.settings = new Settings.ExtensionSettings(this, this.uuid);
        this.settings.bind('mode', 'mode', this._onModeChanged.bind(this));
        this.settings.bind('opacity', 'opacity', this._onVisualSettingsChanged.bind(this));
        this.settings.bind('density', 'density', this._onVisualSettingsChanged.bind(this));
        this.settings.bind('fps', 'fps', this._onFpsChanged.bind(this));
        this.settings.bind('window-interaction', 'windowInteraction', this._onVisualSettingsChanged.bind(this));
        this.settings.bind('accumulation', 'accumulation', this._onVisualSettingsChanged.bind(this));
        this.settings.bind('pause-on-fullscreen', 'pauseOnFullscreen', this._onVisualSettingsChanged.bind(this));
    }

    _createOverlayActor() {
        this.actor = new St.DrawingArea({
            name: 'seasonal-overlay-canvas',
            reactive: false,
            can_focus: false,
            track_hover: false,
            visible: true
        });
        this._updateActorGeometry();

        this._repaintId = this.actor.connect('repaint', this._onRepaint.bind(this));
        Main.uiGroup.add_child(this.actor);
        Main.uiGroup.set_child_above_sibling(this.actor, null);
    }

    _updateActorGeometry() {
        if (!this.actor) {
            return;
        }
        const width = Math.max(1, global.screen_width);
        const height = Math.max(1, global.screen_height);
        this.actor.set_position(0, 0);
        this.actor.set_size(width, height);
        if (this.renderer) {
            this.renderer.resize(width, height);
        }
    }

    _connectLayoutSignals() {
        this._monitorsChangedId = Main.layoutManager.connect(
            'monitors-changed',
            this._updateActorGeometry.bind(this)
        );
    }

    _getRendererOptions() {
        return {
            opacity: Math.max(0.1, Math.min(1.0, this.opacity / 100.0)),
            density: Math.max(0.1, Math.min(1.0, this.density / 100.0)),
            windowInteraction: Boolean(this.windowInteraction),
            accumulation: Math.max(0.1, Math.min(1.0, this.accumulation / 100.0))
        };
    }

    _resolveEffectiveMode() {
        if (this.mode === 'off') {
            return 'off';
        }
        if (this.mode === 'auto') {
            return getSeasonForDate(new Date());
        }
        if (this.mode === 'winter' || this.mode === 'spring' || this.mode === 'summer' || this.mode === 'fall') {
            return this.mode;
        }
        return getSeasonForDate(new Date());
    }

    _rebuildRenderer() {
        if (this.renderer) {
            this.renderer.clear();
            this.renderer = null;
        }

        const effective = this._resolveEffectiveMode();
        this._activeSeason = effective;
        if (effective === 'off') {
            if (this.actor) {
                this.actor.queue_repaint();
            }
            return;
        }

        const width = Math.max(1, global.screen_width);
        const height = Math.max(1, global.screen_height);
        const opts = this._getRendererOptions();

        switch (effective) {
            case 'spring':
                this.renderer = new SpringRenderer(width, height, opts);
                break;
            case 'summer':
                this.renderer = new SummerRenderer(width, height, opts);
                break;
            case 'fall':
                this.renderer = new FallRenderer(width, height, opts);
                break;
            case 'winter':
            default:
                this.renderer = new WinterRenderer(width, height, opts);
                break;
        }
        global.log(`[${this.uuid}] Active renderer: ${effective}`);
    }

    _onModeChanged() {
        this._rebuildRenderer();
        this._restartLoop();
    }

    _onVisualSettingsChanged() {
        if (this.renderer) {
            this.renderer.updateOptions(this._getRendererOptions());
        }
    }

    _onFpsChanged() {
        this._restartLoop();
    }

    _onWindowChanged(windowId, reason, oldRect, newRect) {
        if (this.renderer && typeof this.renderer.onWindowChanged === 'function') {
            this.renderer.onWindowChanged(windowId, reason, oldRect, newRect);
        }
    }

    _onWorkspaceChanged() {
        if (this.renderer && typeof this.renderer.onWorkspaceChanged === 'function') {
            this.renderer.onWorkspaceChanged();
        }
    }

    _stopLoop() {
        if (this._timerId) {
            GLib.Source.remove(this._timerId);
            this._timerId = 0;
        }
        this._lastFrameTimeUs = 0;
    }

    _restartLoop() {
        this._stopLoop();
        if (!this._enabled || !this.renderer) {
            return;
        }

        const clampedFps = Math.max(10, Math.min(60, Number(this.fps) || 30));
        const intervalMs = Math.max(16, Math.round(1000 / clampedFps));
        this._lastFrameTimeUs = GLib.get_monotonic_time();

        this._timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, intervalMs, () => {
            if (!this._enabled) {
                this._timerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _tick() {
        const nowUs = GLib.get_monotonic_time();
        const rawDt = (nowUs - this._lastFrameTimeUs) / 1000000.0;
        this._lastFrameTimeUs = nowUs;

        // Clamp delta so suspend/resume doesn't launch particles across screen
        const dt = Math.max(0.001, Math.min(0.1, rawDt));

        // Periodically re-check calendar date when in 'auto' mode (once per minute)
        if (this.mode === 'auto') {
            const nowMs = Date.now();
            if (nowMs - this._lastSeasonCheckMs > 60000) {
                this._lastSeasonCheckMs = nowMs;
                const expected = this._resolveEffectiveMode();
                if (expected !== this._activeSeason) {
                    this._rebuildRenderer();
                }
            }
        }

        // Pause rendering when a fullscreen window is focused (if enabled)
        const shouldPause = Boolean(
            this.pauseOnFullscreen &&
            this.windowTracker &&
            this.windowTracker.isFullscreenFocused()
        );
        if (shouldPause !== this._paused) {
            this._paused = shouldPause;
            if (this.actor) {
                this.actor.queue_repaint();
            }
        }

        if (!this._paused && this.renderer) {
            const surfaces = (this.windowInteraction && this.windowTracker)
                ? this.windowTracker.getWindowSurfaces()
                : [];
            const bottomBounds = this.windowTracker
                ? this.windowTracker.getBottomBounds()
                : [{ x: 0, x2: Math.max(1, global.screen_width), y: Math.max(1, global.screen_height) }];

            this.renderer.update(dt, surfaces, bottomBounds);
            if (this.actor) {
                this.actor.queue_repaint();
            }
        }
    }

    _onRepaint(area) {
        const cr = area.get_context();
        try {
            cr.save();
            cr.setOperator(Cairo.Operator.CLEAR);
            cr.paint();
            cr.restore();

            if (!this._paused && this.renderer) {
                this.renderer.draw(cr);
            }
        } catch (err) {
            global.logError(`[${this.uuid}] Repaint error: ${err}`);
        } finally {
            cr.$dispose();
        }
    }
}

function init(_metadata) {
    // No-op; resources are created in enable()
}

function enable() {
    if (!overlayInstance) {
        overlayInstance = new SeasonalOverlay(UUID);
    }
    overlayInstance.enable();
}

function disable() {
    if (overlayInstance) {
        overlayInstance.disable();
        overlayInstance = null;
    }
}
