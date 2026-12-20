const Cinnamon = imports.gi.Cinnamon;
const Clutter = imports.gi.Clutter;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Meta = imports.gi.Meta;
const Main = imports.ui.main;

const SCROLL_COOLDOWN_US = 120000; // 120ms between discrete workspace steps
const SMOOTH_SCROLL_THRESHOLD = 0.85;
const OVERLAY_CLOSE_GRACE_US = 320000; // 320ms grace after closing Overview/Expo with Super
const STAGE_HOTKEY_NAME = 'mtw-toggle-overview-stage';

var InputNavigationManager = class InputNavigationManager {
    constructor(uuid, extensionPath, settingsManager, gestureManager) {
        this._uuid = uuid;
        this._extensionPath = extensionPath;
        this._settingsManager = settingsManager;
        this._gestureManager = gestureManager;

        this._subprocess = null;
        this._cancellable = null;
        this._stdinStream = null;
        this._stdoutStream = null;
        this._helperSuperScroll = false;
        this._helperSuperDoubleTap = false;

        this._stageCaptureId = null;
        this._overviewShowingId = null;
        this._overviewHiddenId = null;
        this._expoHiddenId = null;

        this._lastScrollSwitchUs = 0;
        this._smoothAccum = 0;
        this._lastSuperTapUs = 0;
        this._lastOverlayHiddenUs = 0;

        this._menuSuppressTimerId = null;
        this._overviewOpenIdleId = null;

        this._registeredHotkey = '';

        this._connectOverlaySignals();
        this.onSettingsChanged();
    }

    _getWorkspaceManager() {
        return global.workspace_manager || global.screen;
    }

    _connectOverlaySignals() {
        if (Main.overview) {
            this._overviewShowingId = Main.overview.connect('showing', () => {
                this._syncStageCapture();
            });
            this._overviewHiddenId = Main.overview.connect('hidden', () => {
                this._lastOverlayHiddenUs = GLib.get_monotonic_time();
                this._lastSuperTapUs = 0;
                this._smoothAccum = 0;
                this._syncStageCapture();
            });
        }

        if (Main.expo) {
            this._expoHiddenId = Main.expo.connect('hidden', () => {
                this._lastOverlayHiddenUs = GLib.get_monotonic_time();
                this._lastSuperTapUs = 0;
            });
        }
    }

    onSettingsChanged() {
        if (!this._settingsManager) {
            return;
        }

        this._syncHelperProcess();
        this._syncStageCapture();
        this._syncStageHotkey();
    }

    _syncStageHotkey() {
        const desired = (this._settingsManager && this._settingsManager.toggleOverviewStageShortcut)
            ? String(this._settingsManager.toggleOverviewStageShortcut).trim()
            : '';

        if (desired === this._registeredHotkey) {
            return;
        }

        if (this._registeredHotkey) {
            try {
                Main.keybindingManager.removeHotKey(STAGE_HOTKEY_NAME);
            } catch (e) {}
            this._registeredHotkey = '';
        }

        if (!desired) {
            return;
        }

        try {
            const allowedModes =
                Cinnamon.ActionMode.NORMAL |
                Cinnamon.ActionMode.OVERVIEW |
                Cinnamon.ActionMode.EXPO;

            Main.keybindingManager.addHotKey(
                STAGE_HOTKEY_NAME,
                desired,
                this._cycleOverviewStage.bind(this),
                Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                allowedModes
            );
            this._registeredHotkey = desired;
        } catch (e) {
            global.logError(`${this._uuid}: Failed to register stage shortcut '${desired}': ${e}`);
        }
    }

    _cycleOverviewStage() {
        if (!Main.overview) {
            return;
        }

        this._closeActivePanelMenus();

        if (Main.expo && Main.expo.visible) {
            Main.expo.hide();
            return;
        }

        if (Main.overview.visible) {
            if (Main.expo) {
                if (this._gestureManager) {
                    this._gestureManager.transitionView(Main.overview, Main.expo);
                } else {
                    Main.overview.hide();
                    Main.expo.show();
                }
            } else {
                Main.overview.hide();
            }
            return;
        }

        Main.overview.show();
    }

    _syncStageCapture() {
        const shouldCapture = Boolean(
            this._settingsManager &&
            this._settingsManager.enableOverviewScrollWorkspace &&
            Main.overview &&
            Main.overview.visible
        );

        if (shouldCapture && !this._stageCaptureId) {
            this._smoothAccum = 0;
            this._stageCaptureId = global.stage.connect(
                'captured-event',
                this._onStageCapturedEvent.bind(this)
            );
        } else if (!shouldCapture && this._stageCaptureId) {
            try {
                global.stage.disconnect(this._stageCaptureId);
            } catch (e) {}
            this._stageCaptureId = null;
            this._smoothAccum = 0;
        }
    }

    _onStageCapturedEvent(_actor, event) {
        if (!event || event.type() !== Clutter.EventType.SCROLL) {
            return Clutter.EVENT_PROPAGATE;
        }

        if (!this._settingsManager || !this._settingsManager.enableOverviewScrollWorkspace) {
            return Clutter.EVENT_PROPAGATE;
        }

        if (!Main.overview || !Main.overview.visible) {
            return Clutter.EVENT_PROPAGATE;
        }

        if (Main.overview.animationInProgress || Main.overview.gestureInProgress) {
            return Clutter.EVENT_PROPAGATE;
        }

        const direction = event.get_scroll_direction();
        let delta = 0;

        if (direction === Clutter.ScrollDirection.UP || direction === Clutter.ScrollDirection.LEFT) {
            delta = -1;
            this._smoothAccum = 0;
        } else if (direction === Clutter.ScrollDirection.DOWN || direction === Clutter.ScrollDirection.RIGHT) {
            delta = 1;
            this._smoothAccum = 0;
        } else if (direction === Clutter.ScrollDirection.SMOOTH) {
            const [dx, dy] = event.get_scroll_delta();
            const step = Math.abs(dy) >= Math.abs(dx) ? dy : dx;
            if (Math.abs(step) < 0.001) {
                return Clutter.EVENT_STOP;
            }
            this._smoothAccum += step;
            if (Math.abs(this._smoothAccum) >= SMOOTH_SCROLL_THRESHOLD) {
                delta = this._smoothAccum > 0 ? 1 : -1;
                this._smoothAccum = 0;
            } else {
                return Clutter.EVENT_STOP;
            }
        } else {
            return Clutter.EVENT_PROPAGATE;
        }

        if (delta !== 0) {
            this._switchWorkspaceByDelta(delta);
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _syncHelperProcess() {
        const wantSuperScroll = Boolean(this._settingsManager && this._settingsManager.enableSuperScrollWorkspace);
        const wantSuperDoubleTap = Boolean(this._settingsManager && this._settingsManager.enableDoubleTapSuper);

        if (!wantSuperScroll && !wantSuperDoubleTap) {
            this._stopHelperProcess();
            return;
        }

        if (
            this._subprocess &&
            this._helperSuperScroll === wantSuperScroll &&
            this._helperSuperDoubleTap === wantSuperDoubleTap
        ) {
            return;
        }

        this._stopHelperProcess();
        this._startHelperProcess(wantSuperScroll, wantSuperDoubleTap);
    }

    _startHelperProcess(enableSuperScroll, enableSuperDoubleTap) {
        if (!this._extensionPath) {
            return;
        }

        const helperPath = `${this._extensionPath}/lib/x11InputHelper.py`;
        const helperFile = Gio.File.new_for_path(helperPath);
        if (!helperFile.query_exists(null)) {
            global.logError(`${this._uuid}: X11 input helper not found at ${helperPath}`);
            return;
        }

        const argv = ['python3', helperPath];
        if (enableSuperScroll) {
            argv.push('--super-scroll');
        }
        if (enableSuperDoubleTap) {
            argv.push('--super-double-tap');
        }

        try {
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE
            });
            this._subprocess = launcher.spawnv(argv);
            this._cancellable = new Gio.Cancellable();
            this._stdinStream = this._subprocess.get_stdin_pipe();
            this._stdoutStream = new Gio.DataInputStream({
                base_stream: this._subprocess.get_stdout_pipe()
            });
            this._helperSuperScroll = enableSuperScroll;
            this._helperSuperDoubleTap = enableSuperDoubleTap;

            this._readNextHelperLine(this._stdoutStream, this._cancellable);
        } catch (e) {
            global.logError(`${this._uuid}: Failed to start X11 input helper: ${e}`);
            this._stopHelperProcess();
        }
    }

    _readNextHelperLine(stream, cancellable) {
        if (!stream || !cancellable || cancellable.is_cancelled()) {
            return;
        }

        stream.read_line_async(GLib.PRIORITY_DEFAULT, cancellable, (source, res) => {
            if (!this._settingsManager || !cancellable || cancellable.is_cancelled()) {
                return;
            }

            try {
                const [lineBytes] = source.read_line_finish(res);
                if (lineBytes === null) {
                    return;
                }

                const line = new TextDecoder('utf-8').decode(lineBytes).trim();
                if (line) {
                    this._handleHelperMessage(line);
                }

                this._readNextHelperLine(stream, cancellable);
            } catch (e) {
                if (!cancellable.is_cancelled()) {
                    global.logError(`${this._uuid}: X11 input helper read error: ${e}`);
                }
            }
        });
    }

    _stopHelperProcess() {
        if (this._cancellable) {
            try {
                this._cancellable.cancel();
            } catch (e) {}
            this._cancellable = null;
        }

        if (this._stdinStream) {
            try {
                this._stdinStream.close(null);
            } catch (e) {}
            this._stdinStream = null;
        }

        if (this._stdoutStream) {
            try {
                this._stdoutStream.close(null);
            } catch (e) {}
            this._stdoutStream = null;
        }

        if (this._subprocess) {
            try {
                this._subprocess.force_exit();
            } catch (e) {}
            this._subprocess = null;
        }

        this._helperSuperScroll = false;
        this._helperSuperDoubleTap = false;
    }

    _handleHelperMessage(message) {
        if (!this._settingsManager) {
            return;
        }

        if (message === 'SCROLL_UP') {
            if (this._settingsManager.enableSuperScrollWorkspace) {
                this._switchWorkspaceByDelta(-1);
            }
            return;
        }

        if (message === 'SCROLL_DOWN') {
            if (this._settingsManager.enableSuperScrollWorkspace) {
                this._switchWorkspaceByDelta(1);
            }
            return;
        }

        if (message === 'SUPER_SCROLL_RELEASE') {
            this._scheduleSuppressSuperMenu();
            return;
        }

        if (message === 'SUPER_TAP') {
            if (this._settingsManager.enableDoubleTapSuper) {
                this._onSuperTap();
            }
        }
    }

    _switchWorkspaceByDelta(rawDelta) {
        const nowUs = GLib.get_monotonic_time();
        if (nowUs - this._lastScrollSwitchUs < SCROLL_COOLDOWN_US) {
            return;
        }

        const wsManager = this._getWorkspaceManager();
        if (!wsManager) {
            return;
        }

        const count = wsManager.n_workspaces;
        if (count <= 1) {
            return;
        }

        let delta = rawDelta;
        if (this._settingsManager && this._settingsManager.invertScrollDirection) {
            delta = -delta;
        }

        const activeIndex = wsManager.get_active_workspace_index();
        let targetIndex = activeIndex + delta;

        const wrapAround = Boolean(this._settingsManager && this._settingsManager.wrapAroundWorkspaceScroll);
        if (wrapAround) {
            targetIndex = ((targetIndex % count) + count) % count;
        } else {
            if (targetIndex < 0 || targetIndex >= count) {
                return;
            }
        }

        if (targetIndex === activeIndex) {
            return;
        }

        const targetWs = wsManager.get_workspace_by_index(targetIndex);
        if (!targetWs) {
            return;
        }

        this._lastScrollSwitchUs = nowUs;
        targetWs.activate(global.get_current_time());
    }

    _closeActivePanelMenus() {
        try {
            if (Main.panelManager && Array.isArray(Main.panelManager.panels)) {
                for (let i = 0; i < Main.panelManager.panels.length; i++) {
                    const panel = Main.panelManager.panels[i];
                    if (panel && panel._menus && panel._menus._activeMenu) {
                        panel._menus._activeMenu.close(false);
                    }
                }
            }
        } catch (e) {}

        try {
            if (Main.popup_rendering_actor && Main.popup_rendering_actor._delegate) {
                const delegate = Main.popup_rendering_actor._delegate;
                if (typeof delegate.close === 'function') {
                    delegate.close(false);
                }
            }
        } catch (e) {}
    }

    _scheduleSuppressSuperMenu() {
        if (this._menuSuppressTimerId) {
            GLib.source_remove(this._menuSuppressTimerId);
            this._menuSuppressTimerId = null;
        }

        this._menuSuppressTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 35, () => {
            this._menuSuppressTimerId = null;
            this._closeActivePanelMenus();
            return GLib.SOURCE_REMOVE;
        });
    }

    _onSuperTap() {
        const nowUs = GLib.get_monotonic_time();

        // Ignore taps immediately after closing Overview or Expo with Super
        if (nowUs - this._lastOverlayHiddenUs < OVERLAY_CLOSE_GRACE_US) {
            this._lastSuperTapUs = 0;
            return;
        }

        // If Overview is currently open, a single Super tap closes it natively
        if (Main.overview && Main.overview.visible) {
            this._lastSuperTapUs = 0;
            return;
        }

        const rawIntervalMs = this._settingsManager
            ? Number(this._settingsManager.doubleTapSuperInterval)
            : 450;
        const intervalMs = Math.max(200, Math.min(950, isNaN(rawIntervalMs) ? 450 : rawIntervalMs));
        const intervalUs = intervalMs * 1000;

        if (this._lastSuperTapUs > 0 && (nowUs - this._lastSuperTapUs) <= intervalUs) {
            this._lastSuperTapUs = 0;
            this._triggerOverviewFromDoubleTap();
            return;
        }

        this._lastSuperTapUs = nowUs;
    }

    _triggerOverviewFromDoubleTap() {
        if (this._overviewOpenIdleId) {
            GLib.source_remove(this._overviewOpenIdleId);
            this._overviewOpenIdleId = null;
        }

        this._closeActivePanelMenus();

        this._overviewOpenIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._overviewOpenIdleId = null;

            this._closeActivePanelMenus();

            if (!Main.overview) {
                return GLib.SOURCE_REMOVE;
            }

            if (Main.expo && Main.expo.visible) {
                if (this._gestureManager) {
                    this._gestureManager.transitionView(Main.expo, Main.overview);
                } else {
                    Main.expo.hide();
                    Main.overview.show();
                }
                return GLib.SOURCE_REMOVE;
            }

            if (!Main.overview.visible) {
                Main.overview.show();
            }

            return GLib.SOURCE_REMOVE;
        });
    }

    destroy() {
        if (this._menuSuppressTimerId) {
            GLib.source_remove(this._menuSuppressTimerId);
            this._menuSuppressTimerId = null;
        }

        if (this._overviewOpenIdleId) {
            GLib.source_remove(this._overviewOpenIdleId);
            this._overviewOpenIdleId = null;
        }

        if (this._registeredHotkey) {
            try {
                Main.keybindingManager.removeHotKey(STAGE_HOTKEY_NAME);
            } catch (e) {}
            this._registeredHotkey = '';
        }

        if (this._stageCaptureId) {
            try {
                global.stage.disconnect(this._stageCaptureId);
            } catch (e) {}
            this._stageCaptureId = null;
        }

        if (Main.overview && this._overviewShowingId) {
            try {
                Main.overview.disconnect(this._overviewShowingId);
            } catch (e) {}
            this._overviewShowingId = null;
        }

        if (Main.overview && this._overviewHiddenId) {
            try {
                Main.overview.disconnect(this._overviewHiddenId);
            } catch (e) {}
            this._overviewHiddenId = null;
        }

        if (Main.expo && this._expoHiddenId) {
            try {
                Main.expo.disconnect(this._expoHiddenId);
            } catch (e) {}
            this._expoHiddenId = null;
        }

        this._stopHelperProcess();

        this._settingsManager = null;
        this._gestureManager = null;
        this._extensionPath = null;
    }
};
