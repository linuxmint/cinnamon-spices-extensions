const Cinnamon = imports.gi.Cinnamon;
const Clutter = imports.gi.Clutter;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Meta = imports.gi.Meta;
const Main = imports.ui.main;

const SCROLL_COOLDOWN_US = 120000; // 120ms between discrete workspace steps
const SMOOTH_SCROLL_THRESHOLD = 0.85;
const OVERLAY_CLOSE_GRACE_US = 320000; // 320ms grace after closing Overview/Expo with Super
const MIN_SUPER_TAP_DEDUP_US = 45000; // 45ms dedup guard across multiple Wayland Super tap hooks
const WAYLAND_SUPER_POLL_MS = 30; // Active only while Super is physically held on Wayland
const STAGE_HOTKEY_NAME = 'mtw-toggle-overview-stage';
const SWITCH_WS_NEXT_HOTKEY_NAME = 'mtw-switch-workspace-next';
const SWITCH_WS_PREV_HOTKEY_NAME = 'mtw-switch-workspace-prev';
const WAYLAND_SUPER_FALLBACK_HOTKEY = 'mtw-wayland-super-tap';

const SUPER_MODIFIER_MASK =
    Clutter.ModifierType.MOD4_MASK |
    (Clutter.ModifierType.SUPER_MASK || 0);

var InputNavigationManager = class InputNavigationManager {
    constructor(uuid, extensionPath, settingsManager, gestureManager, workspaceSwitchOsd) {
        this._uuid = uuid;
        this._extensionPath = extensionPath;
        this._settingsManager = settingsManager;
        this._gestureManager = gestureManager;
        this._workspaceSwitchOsd = workspaceSwitchOsd || null;
        this._isWayland = this._detectWaylandCompositor();

        this._subprocess = null;
        this._cancellable = null;
        this._stdinStream = null;
        this._stdoutStream = null;
        this._helperSuperScroll = false;
        this._helperSuperDoubleTap = false;

        this._stageCaptureId = null;
        this._overviewShowingId = null;
        this._overviewHiddenId = null;
        this._expoShowingId = null;
        this._expoHiddenId = null;
        this._monitorsChangedId = null;

        this._lastScrollSwitchUs = 0;
        this._smoothAccum = 0;
        this._lastSuperTapUs = 0;
        this._lastSuperEventDedupUs = 0;
        this._lastOverlayHiddenUs = 0;

        this._menuSuppressTimerId = null;
        this._overviewOpenIdleId = null;

        this._registeredHotkey = '';
        this._registeredSwitchNextHotkey = '';
        this._registeredSwitchPrevHotkey = '';

        // Wayland native Super double-tap state
        this._kbmPatched = false;
        this._origAddHotKeyArray = null;
        this._origRemoveHotKey = null;
        this._fallbackSuperBindings = '';
        this._fallbackSyncIdleId = null;
        this._displayOverlayKeyId = null;
        this._stageSuperDown = false;
        this._stageSuperDirty = false;

        // Wayland native Super + Scroll state
        this._backend = null;
        this._backendLastDeviceId = null;
        this._waylandScrollShield = null;
        this._waylandSuperWatchTimerId = null;
        this._waylandSuperSmoothAccum = 0;
        this._waylandSuperUsedScroll = false;
        this._waylandSuperSuppressedUntilRelease = false;

        this._connectOverlaySignals();
        this.onSettingsChanged();
    }

    _detectWaylandCompositor() {
        try {
            if (typeof Meta.is_wayland_compositor === 'function') {
                return Boolean(Meta.is_wayland_compositor());
            }
        } catch (e) {}

        return (
            GLib.getenv('XDG_SESSION_TYPE') === 'wayland' ||
            Boolean(GLib.getenv('WAYLAND_DISPLAY'))
        );
    }

    _getWorkspaceManager() {
        return global.workspace_manager || global.screen;
    }

    _isInternalHotkeyName(name) {
        return (
            name === WAYLAND_SUPER_FALLBACK_HOTKEY ||
            name === STAGE_HOTKEY_NAME ||
            name === SWITCH_WS_NEXT_HOTKEY_NAME ||
            name === SWITCH_WS_PREV_HOTKEY_NAME
        );
    }

    _isSuperKeySymbol(symbol) {
        return symbol === Clutter.KEY_Super_L || symbol === Clutter.KEY_Super_R;
    }

    _normalizeBareSuperBinding(bindingStr) {
        if (!bindingStr) {
            return null;
        }

        const normalized = String(bindingStr).trim().toLowerCase();
        if (normalized === 'super_l') {
            return 'Super_L';
        }
        if (normalized === 'super_r') {
            return 'Super_R';
        }
        return null;
    }

    _bindingsIncludeBareSuper(bindings) {
        if (!Array.isArray(bindings)) {
            return false;
        }

        for (let i = 0; i < bindings.length; i++) {
            if (this._normalizeBareSuperBinding(bindings[i])) {
                return true;
            }
        }
        return false;
    }

    _isSuperModifierDown(event) {
        try {
            if (event) {
                const state = Cinnamon.get_event_state(event);
                if ((state & SUPER_MODIFIER_MASK) !== 0) {
                    return true;
                }
            }
        } catch (e) {}

        try {
            const [, , mods] = global.get_pointer();
            return (mods & SUPER_MODIFIER_MASK) !== 0;
        } catch (e) {
            return false;
        }
    }

    _connectOverlaySignals() {
        if (Main.overview) {
            this._overviewShowingId = Main.overview.connect('showing', () => {
                this._hideWaylandScrollShield();
                this._syncStageCapture();
            });
            this._overviewHiddenId = Main.overview.connect('hidden', () => {
                this._lastOverlayHiddenUs = GLib.get_monotonic_time();
                this._lastSuperTapUs = 0;
                this._smoothAccum = 0;
                this._stageSuperDown = false;
                this._stageSuperDirty = false;
                this._syncStageCapture();
            });
        }

        if (Main.expo) {
            this._expoShowingId = Main.expo.connect('showing', () => {
                this._hideWaylandScrollShield();
                this._syncStageCapture();
            });
            this._expoHiddenId = Main.expo.connect('hidden', () => {
                this._lastOverlayHiddenUs = GLib.get_monotonic_time();
                this._lastSuperTapUs = 0;
                this._stageSuperDown = false;
                this._stageSuperDirty = false;
                this._syncStageCapture();
            });
        }

        if (Main.layoutManager) {
            this._monitorsChangedId = Main.layoutManager.connect('monitors-changed', () => {
                this._resizeWaylandScrollShield();
            });
        }
    }

    onSettingsChanged() {
        if (!this._settingsManager) {
            return;
        }

        if (this._isWayland) {
            this._stopHelperProcess();
            this._syncWaylandSuperDoubleTap();
            this._syncWaylandSuperScroll();
        } else {
            this._teardownWaylandSuperDoubleTap();
            this._teardownWaylandSuperScroll();
            this._syncHelperProcess();
        }

        this._syncStageCapture();
        this._syncStageHotkey();
        this._syncWorkspaceSwitchHotkeys();

        if (!this._settingsManager.showWorkspaceSwitchOsd && this._workspaceSwitchOsd) {
            this._workspaceSwitchOsd.hideImmediate();
        }
    }

    _syncSingleHotkey(hotkeyName, desiredValue, propName, callback, allowedModes) {
        const desired = desiredValue ? String(desiredValue).trim() : '';

        if (desired === this[propName]) {
            return;
        }

        if (this[propName]) {
            try {
                Main.keybindingManager.removeHotKey(hotkeyName);
            } catch (e) {}
            this[propName] = '';
        }

        if (!desired) {
            return;
        }

        try {
            Main.keybindingManager.addHotKey(
                hotkeyName,
                desired,
                callback,
                Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                allowedModes
            );
            this[propName] = desired;
        } catch (e) {
            global.logError(`${this._uuid}: Failed to register shortcut '${desired}' for ${hotkeyName}: ${e}`);
        }
    }

    _syncStageHotkey() {
        const desired = this._settingsManager ? this._settingsManager.toggleOverviewStageShortcut : '';
        const allowedModes =
            Cinnamon.ActionMode.NORMAL |
            Cinnamon.ActionMode.OVERVIEW |
            Cinnamon.ActionMode.EXPO;

        this._syncSingleHotkey(
            STAGE_HOTKEY_NAME,
            desired,
            '_registeredHotkey',
            this._cycleOverviewStage.bind(this),
            allowedModes
        );
    }

    _syncWorkspaceSwitchHotkeys() {
        const allowedModes =
            Cinnamon.ActionMode.NORMAL |
            Cinnamon.ActionMode.OVERVIEW |
            Cinnamon.ActionMode.POPUP;

        const nextShortcut = this._settingsManager ? this._settingsManager.switchWorkspaceShortcut : '';
        this._syncSingleHotkey(
            SWITCH_WS_NEXT_HOTKEY_NAME,
            nextShortcut,
            '_registeredSwitchNextHotkey',
            () => this._switchWorkspaceByShortcut(1),
            allowedModes
        );

        const prevShortcut = this._settingsManager ? this._settingsManager.switchWorkspacePrevShortcut : '';
        this._syncSingleHotkey(
            SWITCH_WS_PREV_HOTKEY_NAME,
            prevShortcut,
            '_registeredSwitchPrevHotkey',
            () => this._switchWorkspaceByShortcut(-1),
            allowedModes
        );
    }

    _cycleOverviewStage() {
        if (!Main.overview) {
            return;
        }

        this._hideWaylandScrollShield();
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
        const wantOverviewScroll = Boolean(
            this._settingsManager &&
            this._settingsManager.enableOverviewScrollWorkspace &&
            Main.overview &&
            Main.overview.visible
        );
        const wantWaylandStageEvents = Boolean(
            this._isWayland &&
            this._settingsManager &&
            (this._settingsManager.enableDoubleTapSuper || this._settingsManager.enableSuperScrollWorkspace)
        );
        const shouldCapture = wantOverviewScroll || wantWaylandStageEvents;

        if (shouldCapture && !this._stageCaptureId) {
            this._smoothAccum = 0;
            this._stageSuperDown = false;
            this._stageSuperDirty = false;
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
            this._stageSuperDown = false;
            this._stageSuperDirty = false;
        }
    }

    _extractScrollDelta(event, accumProp) {
        const direction = event.get_scroll_direction();

        if (direction === Clutter.ScrollDirection.UP || direction === Clutter.ScrollDirection.LEFT) {
            this[accumProp] = 0;
            return { handled: true, delta: -1 };
        }

        if (direction === Clutter.ScrollDirection.DOWN || direction === Clutter.ScrollDirection.RIGHT) {
            this[accumProp] = 0;
            return { handled: true, delta: 1 };
        }

        if (direction === Clutter.ScrollDirection.SMOOTH) {
            const [dx, dy] = event.get_scroll_delta();
            const step = Math.abs(dy) >= Math.abs(dx) ? dy : dx;
            if (Math.abs(step) < 0.001) {
                return { handled: true, delta: 0 };
            }
            this[accumProp] += step;
            if (Math.abs(this[accumProp]) >= SMOOTH_SCROLL_THRESHOLD) {
                const delta = this[accumProp] > 0 ? 1 : -1;
                this[accumProp] = 0;
                return { handled: true, delta: delta };
            }
            return { handled: true, delta: 0 };
        }

        return { handled: false, delta: 0 };
    }

    _onStageCapturedEvent(_actor, event) {
        if (!event || !this._settingsManager) {
            return Clutter.EVENT_PROPAGATE;
        }

        const eventType = event.type();

        if (this._isWayland) {
            if (eventType === Clutter.EventType.KEY_PRESS) {
                const sym = event.get_key_symbol();
                if (this._isSuperKeySymbol(sym)) {
                    if (!this._stageSuperDown) {
                        this._stageSuperDown = true;
                        this._stageSuperDirty = false;
                    }
                    if (this._settingsManager.enableSuperScrollWorkspace) {
                        this._maybeActivateWaylandScrollShield();
                    }
                } else if (this._stageSuperDown) {
                    this._stageSuperDirty = true;
                }
                return Clutter.EVENT_PROPAGATE;
            }

            if (eventType === Clutter.EventType.KEY_RELEASE) {
                const sym = event.get_key_symbol();
                if (this._isSuperKeySymbol(sym)) {
                    const wasCleanTap = this._stageSuperDown && !this._stageSuperDirty;
                    this._stageSuperDown = false;
                    this._stageSuperDirty = false;

                    if (
                        wasCleanTap &&
                        this._settingsManager.enableDoubleTapSuper &&
                        !(Main.overview && Main.overview.visible) &&
                        !(Main.expo && Main.expo.visible)
                    ) {
                        if (this._handleSuperTapAndCheckDouble()) {
                            return Clutter.EVENT_STOP;
                        }
                    }
                }
                return Clutter.EVENT_PROPAGATE;
            }

            if (
                eventType === Clutter.EventType.BUTTON_PRESS ||
                eventType === Clutter.EventType.TOUCH_BEGIN
            ) {
                if (this._stageSuperDown) {
                    this._stageSuperDirty = true;
                }
            }
        }

        if (eventType !== Clutter.EventType.SCROLL) {
            return Clutter.EVENT_PROPAGATE;
        }

        if (this._stageSuperDown) {
            this._stageSuperDirty = true;
        }

        const inOverview = Boolean(Main.overview && Main.overview.visible);
        const overviewAnimating = Boolean(
            inOverview && (Main.overview.animationInProgress || Main.overview.gestureInProgress)
        );

        const handleViaOverviewScroll = Boolean(
            inOverview &&
            !overviewAnimating &&
            this._settingsManager.enableOverviewScrollWorkspace
        );
        const handleViaSuperScroll = Boolean(
            this._isWayland &&
            this._settingsManager.enableSuperScrollWorkspace &&
            !overviewAnimating &&
            this._isSuperModifierDown(event)
        );

        if (!handleViaOverviewScroll && !handleViaSuperScroll) {
            return Clutter.EVENT_PROPAGATE;
        }

        const parsed = this._extractScrollDelta(event, '_smoothAccum');
        if (!parsed.handled) {
            return Clutter.EVENT_PROPAGATE;
        }

        if (handleViaSuperScroll) {
            this._waylandSuperUsedScroll = true;
            this._lastSuperTapUs = 0;
        }

        if (parsed.delta !== 0) {
            this._switchWorkspaceByDelta(parsed.delta, handleViaSuperScroll);
        }

        return Clutter.EVENT_STOP;
    }

    // --- Native Wayland Double-Tap Super -----------------------------------

    _syncWaylandSuperDoubleTap() {
        const wantDoubleTap = Boolean(
            this._isWayland &&
            this._settingsManager &&
            this._settingsManager.enableDoubleTapSuper
        );

        if (!wantDoubleTap) {
            this._teardownWaylandSuperDoubleTap();
            return;
        }

        this._installKeybindingManagerHook();
        this._wrapExistingBareSuperBindings();
        this._syncWaylandFallbackSuperHotkey();

        if (!this._displayOverlayKeyId && global.display) {
            try {
                this._displayOverlayKeyId = global.display.connect('overlay-key', () => {
                    this._hideWaylandScrollShield();
                    if (this._settingsManager && this._settingsManager.enableDoubleTapSuper) {
                        this._handleSuperTapAndCheckDouble();
                    }
                });
            } catch (e) {}
        }
    }

    _createWaylandSuperBindingWrapper(origCallback, flags, allowedModes) {
        const self = this;
        const wrapper = function(display, window, kb, action) {
            self._hideWaylandScrollShield();

            let isBareSuper = true;
            try {
                const ev = Clutter.get_current_event();
                if (ev) {
                    const evType = ev.type();
                    if (evType === Clutter.EventType.KEY_PRESS || evType === Clutter.EventType.KEY_RELEASE) {
                        isBareSuper = self._isSuperKeySymbol(ev.get_key_symbol());
                    }
                } else if (kb && typeof kb.get_modifiers === 'function' && kb.get_modifiers() !== 0) {
                    isBareSuper = false;
                }
            } catch (e) {}

            if (isBareSuper && self._settingsManager && self._settingsManager.enableDoubleTapSuper) {
                if (self._handleSuperTapAndCheckDouble()) {
                    return;
                }
            }

            if (typeof origCallback === 'function') {
                origCallback(display, window, kb, action);
            }
        };

        wrapper._mtwWrapped = true;
        wrapper._mtwOrigCallback = origCallback;
        wrapper._mtwFlags = (flags !== undefined) ? flags : Meta.KeyBindingFlags.IGNORE_AUTOREPEAT;
        wrapper._mtwAllowedModes = allowedModes;
        return wrapper;
    }

    _installKeybindingManagerHook() {
        if (this._kbmPatched || !Main.keybindingManager) {
            return;
        }

        const kbm = Main.keybindingManager;
        if (typeof kbm.addHotKeyArray !== 'function' || typeof kbm.removeHotKey !== 'function') {
            return;
        }

        this._origAddHotKeyArray = kbm.addHotKeyArray;
        this._origRemoveHotKey = kbm.removeHotKey;
        const self = this;

        kbm.addHotKeyArray = function(name, bindings, callback, flags, allowedModes) {
            const isInternalHotkey = self._isInternalHotkeyName(name);
            const hasBareSuper = !isInternalHotkey && self._bindingsIncludeBareSuper(bindings);

            if (hasBareSuper && self._fallbackSuperBindings) {
                self._removeWaylandFallbackSuperHotkey();
            }

            let effectiveCallback = callback;
            if (
                hasBareSuper &&
                self._settingsManager &&
                self._settingsManager.enableDoubleTapSuper &&
                typeof callback === 'function' &&
                !callback._mtwWrapped
            ) {
                effectiveCallback = self._createWaylandSuperBindingWrapper(
                    callback,
                    flags,
                    allowedModes
                );
            }

            const result = self._origAddHotKeyArray.call(
                this,
                name,
                bindings,
                effectiveCallback,
                flags,
                allowedModes
            );

            if (!isInternalHotkey) {
                self._scheduleWaylandFallbackSuperSync();
            }

            return result;
        };

        kbm.removeHotKey = function(name) {
            const result = self._origRemoveHotKey.call(this, name);
            if (!self._isInternalHotkeyName(name)) {
                self._scheduleWaylandFallbackSuperSync();
            }
            return result;
        };

        this._kbmPatched = true;
    }

    _wrapExistingBareSuperBindings() {
        const kbm = Main.keybindingManager;
        if (!kbm || !(kbm.bindings instanceof Map)) {
            return;
        }

        const entries = Array.from(kbm.bindings.entries());
        for (let i = 0; i < entries.length; i++) {
            const [actionId, entry] = entries[i];
            if (
                !entry ||
                !entry.name ||
                this._isInternalHotkeyName(entry.name)
            ) {
                continue;
            }

            if (!this._bindingsIncludeBareSuper(entry.bindings)) {
                continue;
            }

            if (typeof entry.callback !== 'function' || entry.callback._mtwWrapped) {
                continue;
            }

            const wrapped = this._createWaylandSuperBindingWrapper(
                entry.callback,
                Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                entry.allowedModes
            );

            try {
                global.display.remove_keybinding(entry.name);
                kbm.bindings.delete(actionId);

                const newActionId = global.display.add_custom_keybinding_full(
                    entry.name,
                    entry.bindings,
                    wrapped._mtwFlags,
                    wrapped
                );

                if (newActionId !== Meta.KeyBindingAction.NONE) {
                    kbm.bindings.set(newActionId, {
                        name: entry.name,
                        bindings: entry.bindings,
                        callback: wrapped,
                        allowedModes: entry.allowedModes
                    });
                }
            } catch (e) {
                global.logError(`${this._uuid}: Failed to wrap Super binding '${entry.name}': ${e}`);
            }
        }
    }

    _unwrapAllBareSuperBindings() {
        const kbm = Main.keybindingManager;
        if (!kbm || !(kbm.bindings instanceof Map)) {
            return;
        }

        const entries = Array.from(kbm.bindings.entries());
        for (let i = 0; i < entries.length; i++) {
            const [actionId, entry] = entries[i];
            if (!entry || !entry.name || !entry.callback || !entry.callback._mtwWrapped) {
                continue;
            }

            const origCallback = entry.callback._mtwOrigCallback;
            const flags = (entry.callback._mtwFlags !== undefined)
                ? entry.callback._mtwFlags
                : Meta.KeyBindingFlags.IGNORE_AUTOREPEAT;

            try {
                global.display.remove_keybinding(entry.name);
                kbm.bindings.delete(actionId);

                if (typeof origCallback === 'function') {
                    const restoredId = global.display.add_custom_keybinding_full(
                        entry.name,
                        entry.bindings,
                        flags,
                        origCallback
                    );

                    if (restoredId !== Meta.KeyBindingAction.NONE) {
                        kbm.bindings.set(restoredId, {
                            name: entry.name,
                            bindings: entry.bindings,
                            callback: origCallback,
                            allowedModes: entry.allowedModes
                        });
                    }
                }
            } catch (e) {
                global.logError(`${this._uuid}: Failed to restore Super binding '${entry.name}': ${e}`);
            }
        }
    }

    _getExternallyBoundSuperKeys() {
        const bound = new Set();
        const kbm = Main.keybindingManager;
        if (!kbm || !(kbm.bindings instanceof Map)) {
            return bound;
        }

        for (const entry of kbm.bindings.values()) {
            if (
                !entry ||
                !entry.name ||
                this._isInternalHotkeyName(entry.name) ||
                !Array.isArray(entry.bindings)
            ) {
                continue;
            }

            for (let i = 0; i < entry.bindings.length; i++) {
                const norm = this._normalizeBareSuperBinding(entry.bindings[i]);
                if (norm) {
                    bound.add(norm);
                }
            }
        }

        return bound;
    }

    _scheduleWaylandFallbackSuperSync() {
        if (this._fallbackSyncIdleId) {
            GLib.source_remove(this._fallbackSyncIdleId);
            this._fallbackSyncIdleId = null;
        }

        this._fallbackSyncIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._fallbackSyncIdleId = null;
            if (this._isWayland && this._settingsManager && this._settingsManager.enableDoubleTapSuper) {
                this._wrapExistingBareSuperBindings();
                this._syncWaylandFallbackSuperHotkey();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _removeWaylandFallbackSuperHotkey() {
        if (!this._fallbackSuperBindings || !Main.keybindingManager) {
            this._fallbackSuperBindings = '';
            return;
        }

        try {
            if (this._origRemoveHotKey) {
                this._origRemoveHotKey.call(Main.keybindingManager, WAYLAND_SUPER_FALLBACK_HOTKEY);
            } else {
                Main.keybindingManager.removeHotKey(WAYLAND_SUPER_FALLBACK_HOTKEY);
            }
        } catch (e) {}

        this._fallbackSuperBindings = '';
    }

    _syncWaylandFallbackSuperHotkey() {
        if (!this._isWayland || !this._settingsManager || !this._settingsManager.enableDoubleTapSuper) {
            this._removeWaylandFallbackSuperHotkey();
            return;
        }

        const externalSuper = this._getExternallyBoundSuperKeys();
        const needed = [];
        if (!externalSuper.has('Super_L')) {
            needed.push('Super_L');
        }
        if (!externalSuper.has('Super_R')) {
            needed.push('Super_R');
        }

        const desiredKey = needed.join('::');
        if (desiredKey === this._fallbackSuperBindings) {
            return;
        }

        this._removeWaylandFallbackSuperHotkey();

        if (needed.length === 0 || !Main.keybindingManager) {
            return;
        }

        try {
            const addFn = this._origAddHotKeyArray || Main.keybindingManager.addHotKeyArray;
            const allowedModes = Cinnamon.ActionMode.NORMAL | Cinnamon.ActionMode.POPUP;
            const ok = addFn.call(
                Main.keybindingManager,
                WAYLAND_SUPER_FALLBACK_HOTKEY,
                needed,
                () => {
                    this._hideWaylandScrollShield();
                    if (this._settingsManager && this._settingsManager.enableDoubleTapSuper) {
                        this._handleSuperTapAndCheckDouble();
                    }
                },
                Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                allowedModes
            );
            if (ok) {
                this._fallbackSuperBindings = desiredKey;
            }
        } catch (e) {
            global.logError(`${this._uuid}: Failed to bind Wayland fallback Super hotkey: ${e}`);
        }
    }

    _teardownWaylandSuperDoubleTap() {
        if (this._fallbackSyncIdleId) {
            GLib.source_remove(this._fallbackSyncIdleId);
            this._fallbackSyncIdleId = null;
        }

        if (global.display && this._displayOverlayKeyId) {
            try {
                global.display.disconnect(this._displayOverlayKeyId);
            } catch (e) {}
            this._displayOverlayKeyId = null;
        }

        this._removeWaylandFallbackSuperHotkey();

        if (this._kbmPatched && Main.keybindingManager) {
            if (this._origAddHotKeyArray) {
                Main.keybindingManager.addHotKeyArray = this._origAddHotKeyArray;
            }
            if (this._origRemoveHotKey) {
                Main.keybindingManager.removeHotKey = this._origRemoveHotKey;
            }
        }

        this._kbmPatched = false;
        this._origAddHotKeyArray = null;
        this._origRemoveHotKey = null;

        this._unwrapAllBareSuperBindings();
    }

    // --- Native Wayland Super + Scroll -------------------------------------

    _syncWaylandSuperScroll() {
        const wantSuperScroll = Boolean(
            this._isWayland &&
            this._settingsManager &&
            this._settingsManager.enableSuperScrollWorkspace
        );

        if (!wantSuperScroll) {
            this._teardownWaylandSuperScroll();
            return;
        }

        this._ensureWaylandScrollShield();

        if (!this._backend && typeof Meta.get_backend === 'function') {
            try {
                this._backend = Meta.get_backend();
            } catch (e) {
                this._backend = null;
            }
        }

        if (this._backend && !this._backendLastDeviceId) {
            try {
                this._backendLastDeviceId = this._backend.connect(
                    'last-device-changed',
                    this._onWaylandLastDeviceChanged.bind(this)
                );
            } catch (e) {
                this._backendLastDeviceId = null;
            }
        }
    }

    _ensureWaylandScrollShield() {
        if (this._waylandScrollShield || !Main.uiGroup) {
            return;
        }

        const shield = new Clutter.Actor({
            name: 'mtw-wayland-super-scroll-shield',
            reactive: true,
            opacity: 0,
            visible: false,
            x: 0,
            y: 0,
            width: global.screen_width || 1,
            height: global.screen_height || 1
        });

        shield.connect('scroll-event', (_actor, event) => {
            return this._onWaylandShieldScrollEvent(event);
        });

        shield.connect('button-press-event', () => {
            this._waylandSuperSuppressedUntilRelease = true;
            this._lastSuperTapUs = 0;
            this._hideWaylandScrollShield();
            return Clutter.EVENT_PROPAGATE;
        });

        Main.uiGroup.add_child(shield);
        this._waylandScrollShield = shield;
    }

    _resizeWaylandScrollShield() {
        if (!this._waylandScrollShield) {
            return;
        }

        try {
            this._waylandScrollShield.set_position(0, 0);
            this._waylandScrollShield.set_size(
                Math.max(1, global.screen_width || 1),
                Math.max(1, global.screen_height || 1)
            );
        } catch (e) {}
    }

    _onWaylandLastDeviceChanged() {
        if (
            !this._isWayland ||
            !this._settingsManager ||
            !this._settingsManager.enableSuperScrollWorkspace
        ) {
            return;
        }

        if (this._isSuperModifierDown(null)) {
            if (!this._waylandSuperSuppressedUntilRelease) {
                this._maybeActivateWaylandScrollShield();
            }
        } else {
            this._waylandSuperSuppressedUntilRelease = false;
            this._hideWaylandScrollShield();
        }
    }

    _maybeActivateWaylandScrollShield() {
        if (
            !this._isWayland ||
            !this._settingsManager ||
            !this._settingsManager.enableSuperScrollWorkspace ||
            this._waylandSuperSuppressedUntilRelease
        ) {
            return;
        }

        if (
            (Main.overview && Main.overview.visible) ||
            (Main.expo && Main.expo.visible) ||
            (typeof Main.modalCount === 'number' && Main.modalCount > 0)
        ) {
            return;
        }

        this._ensureWaylandScrollShield();
        if (!this._waylandScrollShield) {
            return;
        }

        if (!this._waylandScrollShield.visible) {
            this._waylandSuperSmoothAccum = 0;
            this._waylandSuperUsedScroll = false;
            this._resizeWaylandScrollShield();
            try {
                if (Main.uiGroup) {
                    Main.uiGroup.set_child_above_sibling(this._waylandScrollShield, null);
                }
            } catch (e) {}
            this._waylandScrollShield.show();
            try {
                global.sync_pointer();
            } catch (e) {}
        }

        this._startWaylandSuperReleaseWatch();
    }

    _startWaylandSuperReleaseWatch() {
        if (this._waylandSuperWatchTimerId) {
            return;
        }

        this._waylandSuperWatchTimerId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            WAYLAND_SUPER_POLL_MS,
            () => {
                if (!this._settingsManager || !this._settingsManager.enableSuperScrollWorkspace) {
                    this._waylandSuperWatchTimerId = null;
                    this._waylandSuperSuppressedUntilRelease = false;
                    this._hideWaylandScrollShield();
                    return GLib.SOURCE_REMOVE;
                }

                const superDown = this._isSuperModifierDown(null);
                if (!superDown) {
                    this._waylandSuperWatchTimerId = null;
                    const usedScroll = this._waylandSuperUsedScroll;
                    this._waylandSuperUsedScroll = false;
                    this._waylandSuperSuppressedUntilRelease = false;
                    this._hideWaylandScrollShield();
                    if (usedScroll) {
                        this._lastSuperTapUs = 0;
                        this._scheduleSuppressSuperMenu();
                    }
                    return GLib.SOURCE_REMOVE;
                }

                if (
                    (Main.overview && Main.overview.visible) ||
                    (Main.expo && Main.expo.visible) ||
                    (typeof Main.modalCount === 'number' && Main.modalCount > 0)
                ) {
                    this._hideWaylandScrollShieldActorOnly();
                }

                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    _hideWaylandScrollShieldActorOnly() {
        if (this._waylandScrollShield && this._waylandScrollShield.visible) {
            this._waylandScrollShield.hide();
            this._waylandSuperSmoothAccum = 0;
            try {
                global.sync_pointer();
            } catch (e) {}
        }
    }

    _hideWaylandScrollShield() {
        if (this._waylandSuperWatchTimerId) {
            GLib.source_remove(this._waylandSuperWatchTimerId);
            this._waylandSuperWatchTimerId = null;
        }

        this._waylandSuperUsedScroll = false;
        this._hideWaylandScrollShieldActorOnly();
    }

    _onWaylandShieldScrollEvent(event) {
        if (
            !event ||
            !this._settingsManager ||
            !this._settingsManager.enableSuperScrollWorkspace
        ) {
            this._hideWaylandScrollShield();
            return Clutter.EVENT_PROPAGATE;
        }

        if (!this._isSuperModifierDown(event)) {
            this._waylandSuperSuppressedUntilRelease = false;
            this._hideWaylandScrollShield();
            return Clutter.EVENT_PROPAGATE;
        }

        const parsed = this._extractScrollDelta(event, '_waylandSuperSmoothAccum');
        if (!parsed.handled) {
            return Clutter.EVENT_PROPAGATE;
        }

        this._waylandSuperUsedScroll = true;
        this._lastSuperTapUs = 0;

        if (parsed.delta !== 0) {
            this._switchWorkspaceByDelta(parsed.delta, true);
        }

        return Clutter.EVENT_STOP;
    }

    _teardownWaylandSuperScroll() {
        this._hideWaylandScrollShield();
        this._waylandSuperSuppressedUntilRelease = false;

        if (this._backend && this._backendLastDeviceId) {
            try {
                this._backend.disconnect(this._backendLastDeviceId);
            } catch (e) {}
            this._backendLastDeviceId = null;
        }
        this._backend = null;

        if (this._waylandScrollShield) {
            const parent = this._waylandScrollShield.get_parent();
            if (parent) {
                parent.remove_child(this._waylandScrollShield);
            }
            try {
                this._waylandScrollShield.destroy();
            } catch (e) {}
            this._waylandScrollShield = null;
        }
    }

    // --- X11 Input Helper Subprocess ---------------------------------------

    _syncHelperProcess() {
        if (this._isWayland) {
            this._stopHelperProcess();
            return;
        }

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
        if (!this._extensionPath || this._isWayland) {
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
                this._switchWorkspaceByDelta(-1, true);
            }
            return;
        }

        if (message === 'SCROLL_DOWN') {
            if (this._settingsManager.enableSuperScrollWorkspace) {
                this._switchWorkspaceByDelta(1, true);
            }
            return;
        }

        if (message === 'SUPER_SCROLL_RELEASE') {
            this._scheduleSuppressSuperMenu();
            return;
        }

        if (message === 'SUPER_TAP') {
            if (this._settingsManager.enableDoubleTapSuper) {
                this._handleSuperTapAndCheckDouble();
            }
        }
    }

    // --- Workspace Switching & Overview Trigger ----------------------------

    _showWorkspaceOsd(workspaceIndex, totalWorkspaces) {
        if (this._workspaceSwitchOsd) {
            this._workspaceSwitchOsd.show(workspaceIndex, totalWorkspaces);
        }
    }

    _switchWorkspaceByShortcut(delta) {
        this._hideWaylandScrollShield();
        this._lastSuperTapUs = 0;

        const wsManager = this._getWorkspaceManager();
        if (!wsManager) {
            return;
        }

        const count = wsManager.n_workspaces;
        if (count <= 0) {
            return;
        }

        const activeIndex = wsManager.get_active_workspace_index();
        if (count === 1) {
            this._showWorkspaceOsd(activeIndex, count);
            return;
        }

        const targetIndex = (((activeIndex + delta) % count) + count) % count;
        const targetWs = wsManager.get_workspace_by_index(targetIndex);
        if (!targetWs) {
            return;
        }

        targetWs.activate(global.get_current_time());
        this._showWorkspaceOsd(targetIndex, count);
    }

    _switchWorkspaceByDelta(rawDelta, showOsd) {
        const nowUs = GLib.get_monotonic_time();
        if (nowUs - this._lastScrollSwitchUs < SCROLL_COOLDOWN_US) {
            return;
        }

        const wsManager = this._getWorkspaceManager();
        if (!wsManager) {
            return;
        }

        const count = wsManager.n_workspaces;
        const activeIndex = wsManager.get_active_workspace_index();
        if (count <= 1) {
            if (showOsd && count === 1) {
                this._lastScrollSwitchUs = nowUs;
                this._showWorkspaceOsd(activeIndex, count);
            }
            return;
        }

        let delta = rawDelta;
        if (this._settingsManager && this._settingsManager.invertScrollDirection) {
            delta = -delta;
        }

        let targetIndex = activeIndex + delta;

        const wrapAround = Boolean(this._settingsManager && this._settingsManager.wrapAroundWorkspaceScroll);
        if (wrapAround) {
            targetIndex = ((targetIndex % count) + count) % count;
        } else {
            if (targetIndex < 0 || targetIndex >= count) {
                if (showOsd) {
                    this._lastScrollSwitchUs = nowUs;
                    this._showWorkspaceOsd(activeIndex, count);
                }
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

        if (showOsd) {
            this._showWorkspaceOsd(targetIndex, count);
        }
    }

    _closeActivePanelMenus() {
        try {
            if (Array.isArray(global.menuStack) && global.menuStack.length > 0) {
                const openMenus = global.menuStack.slice();
                for (let i = openMenus.length - 1; i >= 0; i--) {
                    const menu = openMenus[i];
                    if (menu && typeof menu.close === 'function') {
                        menu.close(false);
                    }
                }
            }
        } catch (e) {}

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

    _handleSuperTapAndCheckDouble() {
        const nowUs = GLib.get_monotonic_time();

        if (nowUs - this._lastSuperEventDedupUs < MIN_SUPER_TAP_DEDUP_US) {
            return false;
        }
        this._lastSuperEventDedupUs = nowUs;

        if (nowUs - this._lastOverlayHiddenUs < OVERLAY_CLOSE_GRACE_US) {
            this._lastSuperTapUs = 0;
            return false;
        }

        if (Main.overview && Main.overview.visible) {
            this._lastSuperTapUs = 0;
            return false;
        }

        const rawIntervalMs = this._settingsManager
            ? Number(this._settingsManager.doubleTapSuperInterval)
            : 450;
        const intervalMs = Math.max(200, Math.min(950, isNaN(rawIntervalMs) ? 450 : rawIntervalMs));
        const intervalUs = intervalMs * 1000;

        if (this._lastSuperTapUs > 0 && (nowUs - this._lastSuperTapUs) <= intervalUs) {
            this._lastSuperTapUs = 0;
            this._triggerOverviewFromDoubleTap();
            return true;
        }

        this._lastSuperTapUs = nowUs;
        return false;
    }

    _triggerOverviewFromDoubleTap() {
        if (this._overviewOpenIdleId) {
            GLib.source_remove(this._overviewOpenIdleId);
            this._overviewOpenIdleId = null;
        }

        this._hideWaylandScrollShield();
        this._closeActivePanelMenus();

        this._overviewOpenIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._overviewOpenIdleId = null;

            this._hideWaylandScrollShield();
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

        this._teardownWaylandSuperDoubleTap();
        this._teardownWaylandSuperScroll();

        if (this._registeredHotkey) {
            try {
                Main.keybindingManager.removeHotKey(STAGE_HOTKEY_NAME);
            } catch (e) {}
            this._registeredHotkey = '';
        }

        if (this._registeredSwitchNextHotkey) {
            try {
                Main.keybindingManager.removeHotKey(SWITCH_WS_NEXT_HOTKEY_NAME);
            } catch (e) {}
            this._registeredSwitchNextHotkey = '';
        }

        if (this._registeredSwitchPrevHotkey) {
            try {
                Main.keybindingManager.removeHotKey(SWITCH_WS_PREV_HOTKEY_NAME);
            } catch (e) {}
            this._registeredSwitchPrevHotkey = '';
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

        if (Main.expo && this._expoShowingId) {
            try {
                Main.expo.disconnect(this._expoShowingId);
            } catch (e) {}
            this._expoShowingId = null;
        }

        if (Main.expo && this._expoHiddenId) {
            try {
                Main.expo.disconnect(this._expoHiddenId);
            } catch (e) {}
            this._expoHiddenId = null;
        }

        if (Main.layoutManager && this._monitorsChangedId) {
            try {
                Main.layoutManager.disconnect(this._monitorsChangedId);
            } catch (e) {}
            this._monitorsChangedId = null;
        }

        this._stopHelperProcess();

        this._settingsManager = null;
        this._gestureManager = null;
        this._workspaceSwitchOsd = null;
        this._extensionPath = null;
    }
};
