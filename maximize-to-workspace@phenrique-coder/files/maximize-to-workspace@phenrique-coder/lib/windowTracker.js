const GLib = imports.gi.GLib;
const Main = imports.ui.main;

const INITIAL_WINDOW_DELAY_MS = 90;
const STATE_CHANGE_DEBOUNCE_MS = 60;
const WORKSPACE_CLEANUP_DELAY_MS = 90;
const WAYLAND_WORKSPACE_CLEANUP_DELAY_MS = 250;
const UNMANAGED_RETURN_DELAY_MS = 60;
const WAYLAND_UNMANAGED_RETURN_DELAY_MS = 80;

var WindowTracker = class WindowTracker {
    constructor(uuid, settingsManager, workspaceManager) {
        this._uuid = uuid;
        this._settingsManager = settingsManager;
        this._workspaceManager = workspaceManager;

        this._trackedWindows = new Map();
        this._cleanupTimerId = null;
        this._unmanagedTimerId = null;
        this._pendingUnmanagedTargets = [];
        this._pendingCleanupTarget = null;
        this._pendingProtectedWorkspace = null;
        this._windowCreatedSignalId = null;
        this._activeWsChangedSignalId = null;
        this._overviewHiddenSignalId = null;
        this._expoHiddenSignalId = null;

        this._lastActiveWorkspace = this._workspaceManager.getActiveWorkspace();
        this._pendingDeferredSweep = false;

        this._connectGlobalSignals();
        this._trackExistingWindows();
    }

    _getWorkspaceManager() {
        return global.workspace_manager || global.screen;
    }

    _getCleanupDelayMs() {
        if (this._workspaceManager && this._workspaceManager.isWaylandCompositor()) {
            return WAYLAND_WORKSPACE_CLEANUP_DELAY_MS;
        }
        return WORKSPACE_CLEANUP_DELAY_MS;
    }

    _getUnmanagedReturnDelayMs() {
        if (this._workspaceManager && this._workspaceManager.isWaylandCompositor()) {
            return WAYLAND_UNMANAGED_RETURN_DELAY_MS;
        }
        return UNMANAGED_RETURN_DELAY_MS;
    }

    _connectGlobalSignals() {
        this._windowCreatedSignalId = global.display.connect(
            'window-created',
            this._onWindowCreated.bind(this)
        );

        const wsManager = this._getWorkspaceManager();
        if (wsManager) {
            this._activeWsChangedSignalId = wsManager.connect(
                'active-workspace-changed',
                this._onActiveWorkspaceChanged.bind(this)
            );
        }

        if (Main.overview) {
            this._overviewHiddenSignalId = Main.overview.connect(
                'hidden',
                this._onOverlayHidden.bind(this)
            );
        }

        if (Main.expo) {
            this._expoHiddenSignalId = Main.expo.connect(
                'hidden',
                this._onOverlayHidden.bind(this)
            );
        }
    }

    _isOverlayOpen() {
        const overviewOpen = Boolean(Main.overview && Main.overview.visible);
        const expoOpen = Boolean(Main.expo && Main.expo.visible);
        return overviewOpen || expoOpen;
    }

    _onOverlayHidden() {
        if (this._isOverlayOpen() || !this._pendingDeferredSweep) {
            return;
        }

        const targetWorkspace = this._pendingCleanupTarget;
        const protectedWorkspace = this._pendingProtectedWorkspace;
        this._pendingDeferredSweep = false;
        this._pendingCleanupTarget = null;
        this._pendingProtectedWorkspace = null;

        this._scheduleWorkspaceCleanup(targetWorkspace, protectedWorkspace);
    }

    _onActiveWorkspaceChanged() {
        if (!this._workspaceManager) {
            return;
        }

        const previousWorkspace = this._lastActiveWorkspace;
        const currentWorkspace = this._workspaceManager.getActiveWorkspace();
        this._lastActiveWorkspace = currentWorkspace;

        if (previousWorkspace && previousWorkspace !== currentWorkspace) {
            this._scheduleWorkspaceCleanup(previousWorkspace, currentWorkspace);
        }
    }

    _trackExistingWindows() {
        const actors = global.get_window_actors();
        for (let i = 0; i < actors.length; i++) {
            const metaWindow = actors[i] ? actors[i].meta_window : null;
            if (metaWindow) {
                this._trackWindow(metaWindow, false);
            }
        }
    }

    _onWindowCreated(_display, metaWindow) {
        if (!metaWindow) {
            return;
        }

        this._trackWindow(metaWindow, true);
    }

    _trackWindow(metaWindow, evaluateAfterDelay) {
        if (!metaWindow || this._trackedWindows.has(metaWindow)) {
            return;
        }

        const entry = {
            signals: [],
            debounceId: null,
            lastWorkspace: metaWindow.get_workspace(),
            originalWorkspace: null,
            originalWorkspaceIndex: -1,
            dedicatedWorkspace: null,
            processing: false
        };

        const onStateChanged = () => {
            this._scheduleEvaluation(metaWindow, STATE_CHANGE_DEBOUNCE_MS);
        };

        entry.signals.push(metaWindow.connect('notify::maximized-horizontally', onStateChanged));
        entry.signals.push(metaWindow.connect('notify::maximized-vertically', onStateChanged));
        entry.signals.push(metaWindow.connect('notify::fullscreen', onStateChanged));
        entry.signals.push(metaWindow.connect('shown', onStateChanged));
        entry.signals.push(metaWindow.connect('notify::wm-class', () => {
            if (!entry.dedicatedWorkspace && this._isWindowInTargetState(metaWindow)) {
                this._scheduleEvaluation(metaWindow, STATE_CHANGE_DEBOUNCE_MS);
            }
        }));
        entry.signals.push(metaWindow.connect('workspace-changed', () => {
            this._onWindowWorkspaceChanged(metaWindow);
        }));
        entry.signals.push(metaWindow.connect('unmanaged', () => {
            this._onWindowUnmanaged(metaWindow);
        }));

        this._trackedWindows.set(metaWindow, entry);

        if (evaluateAfterDelay) {
            this._scheduleEvaluation(metaWindow, INITIAL_WINDOW_DELAY_MS);
        }
    }

    _onWindowWorkspaceChanged(metaWindow) {
        const entry = this._trackedWindows.get(metaWindow);
        if (!entry || !this._workspaceManager) {
            return;
        }

        const previousWorkspace = entry.lastWorkspace;
        const currentWorkspace = metaWindow.get_workspace();
        entry.lastWorkspace = currentWorkspace;

        if (!entry.processing && previousWorkspace && previousWorkspace !== currentWorkspace) {
            this._scheduleWorkspaceCleanup(previousWorkspace, currentWorkspace);
        }
    }

    _scheduleWorkspaceCleanup(targetWorkspace, protectedWorkspace) {
        if (!this._workspaceManager || !this._settingsManager || !this._settingsManager.removeEmptyWorkspace) {
            return;
        }

        if (this._settingsManager.isDynamicWorkspacesEnabled()) {
            return;
        }

        if (targetWorkspace) {
            this._pendingCleanupTarget = targetWorkspace;
        }
        if (protectedWorkspace !== undefined) {
            this._pendingProtectedWorkspace = protectedWorkspace;
        }

        if (this._cleanupTimerId) {
            GLib.source_remove(this._cleanupTimerId);
            this._cleanupTimerId = null;
        }

        if (this._isOverlayOpen()) {
            this._pendingDeferredSweep = true;
            return;
        }

        const delayMs = this._getCleanupDelayMs();
        this._cleanupTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._cleanupTimerId = null;

            const scheduledTarget = this._pendingCleanupTarget;
            const scheduledProtected = this._pendingProtectedWorkspace;
            this._pendingCleanupTarget = null;
            this._pendingProtectedWorkspace = null;

            if (!this._workspaceManager || !this._settingsManager) {
                return GLib.SOURCE_REMOVE;
            }

            if (this._isOverlayOpen()) {
                this._pendingCleanupTarget = scheduledTarget;
                this._pendingProtectedWorkspace = scheduledProtected;
                this._pendingDeferredSweep = true;
                return GLib.SOURCE_REMOVE;
            }

            try {
                let removed = false;
                if (scheduledTarget && scheduledTarget !== scheduledProtected) {
                    removed = this._workspaceManager.removeWorkspaceIfEmpty(
                        scheduledTarget,
                        null,
                        scheduledProtected
                    );
                }

                if (!removed) {
                    removed = this._workspaceManager.sweepEmptyWorkspaces({
                        protectedWorkspace: scheduledProtected || null
                    });
                }

                if (removed && this._workspaceManager.hasCreatedWorkspaces()) {
                    this._scheduleWorkspaceCleanup(null, scheduledProtected || null);
                }
            } catch (e) {
                global.logError(`${this._uuid}: Error cleaning up empty workspaces: ${e}`);
            }

            return GLib.SOURCE_REMOVE;
        });
    }

    _scheduleEvaluation(metaWindow, delayMs) {
        const entry = this._trackedWindows.get(metaWindow);
        if (!entry) {
            return;
        }

        if (entry.debounceId) {
            GLib.source_remove(entry.debounceId);
            entry.debounceId = null;
        }

        entry.debounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            entry.debounceId = null;
            this._evaluateWindow(metaWindow);
            return GLib.SOURCE_REMOVE;
        });
    }

    _isWindowInTargetState(metaWindow) {
        const isFullyMaximized = Boolean(metaWindow.maximized_horizontally && metaWindow.maximized_vertically);
        const isFullscreen = Boolean(this._settingsManager.handleFullscreen && metaWindow.is_fullscreen());
        return isFullyMaximized || isFullscreen;
    }

    _isMonitorAllowed(metaWindow) {
        const primaryMonitor = global.display.get_primary_monitor();
        const winMonitor = metaWindow.get_monitor();

        if (this._settingsManager.primaryMonitorOnly || this._settingsManager.isWorkspacesOnlyOnPrimary()) {
            return winMonitor === primaryMonitor;
        }

        return true;
    }

    _resolveOriginalWorkspace(entry) {
        if (!entry) {
            return null;
        }

        if (entry.originalWorkspace && this._workspaceManager.isWorkspaceValid(entry.originalWorkspace)) {
            return entry.originalWorkspace;
        }

        if (entry.originalWorkspaceIndex >= 0) {
            return this._workspaceManager.getWorkspaceByIndex(entry.originalWorkspaceIndex);
        }

        return null;
    }

    _evaluateWindow(metaWindow) {
        const entry = this._trackedWindows.get(metaWindow);
        if (!entry || entry.processing || !this._settingsManager || !this._workspaceManager) {
            return;
        }

        if (metaWindow.minimized) {
            return;
        }

        entry.processing = true;
        try {
            const currentWorkspace = metaWindow.get_workspace();
            if (!currentWorkspace) {
                return;
            }
            entry.lastWorkspace = currentWorkspace;

            const inTargetState = this._isWindowInTargetState(metaWindow);

            if (inTargetState && !entry.dedicatedWorkspace) {
                if (!this._workspaceManager.isEligibleWindow(metaWindow)) {
                    return;
                }

                if (this._settingsManager.isBlacklisted(metaWindow)) {
                    return;
                }

                if (!this._isMonitorAllowed(metaWindow)) {
                    return;
                }

                const monitorIndex = metaWindow.get_monitor();
                if (!this._workspaceManager.hasOtherWindows(currentWorkspace, metaWindow, monitorIndex)) {
                    return;
                }

                const targetWorkspace = this._workspaceManager.findOrCreateTargetWorkspace(currentWorkspace);
                if (!targetWorkspace || targetWorkspace === currentWorkspace) {
                    return;
                }

                entry.originalWorkspace = currentWorkspace;
                entry.originalWorkspaceIndex = currentWorkspace.index();
                entry.dedicatedWorkspace = targetWorkspace;
                entry.lastWorkspace = targetWorkspace;

                this._workspaceManager.moveWindowToWorkspace(metaWindow, targetWorkspace, true);
                this._lastActiveWorkspace = targetWorkspace;
                return;
            }

            if (!inTargetState && entry.dedicatedWorkspace) {
                const dedicatedWorkspace = entry.dedicatedWorkspace;
                const originalWorkspace = this._resolveOriginalWorkspace(entry);

                entry.dedicatedWorkspace = null;
                entry.originalWorkspace = null;
                entry.originalWorkspaceIndex = -1;

                let destinationWorkspace = currentWorkspace;
                if (
                    this._settingsManager.returnToOriginalWorkspace &&
                    originalWorkspace &&
                    originalWorkspace !== currentWorkspace
                ) {
                    this._workspaceManager.moveWindowToWorkspace(metaWindow, originalWorkspace, true);
                    entry.lastWorkspace = originalWorkspace;
                    this._lastActiveWorkspace = originalWorkspace;
                    destinationWorkspace = originalWorkspace;
                }

                const cleanupWs = currentWorkspace || dedicatedWorkspace;
                this._scheduleWorkspaceCleanup(cleanupWs, destinationWorkspace);
            }
        } catch (e) {
            global.logError(`${this._uuid}: Error evaluating window state: ${e}`);
        } finally {
            entry.processing = false;
        }
    }

    _onWindowUnmanaged(metaWindow) {
        const entry = this._trackedWindows.get(metaWindow);
        if (!entry) {
            return;
        }

        const wasEligible = this._workspaceManager ? this._workspaceManager.isEligibleWindow(metaWindow) : false;
        const lastWorkspace = entry.lastWorkspace || metaWindow.get_workspace();
        const dedicatedWorkspace = entry.dedicatedWorkspace;
        const originalWorkspace = this._resolveOriginalWorkspace(entry);

        this._detachWindowEntry(metaWindow, entry);
        this._trackedWindows.delete(metaWindow);

        if (!this._workspaceManager || (!wasEligible && !dedicatedWorkspace)) {
            return;
        }

        const targetWorkspace = dedicatedWorkspace || lastWorkspace;
        if (!targetWorkspace) {
            return;
        }

        if (this._pendingUnmanagedTargets) {
            this._pendingUnmanagedTargets.push({
                targetWorkspace: targetWorkspace,
                originalWorkspace: originalWorkspace
            });
        }

        if (this._unmanagedTimerId) {
            GLib.source_remove(this._unmanagedTimerId);
            this._unmanagedTimerId = null;
        }

        const delayMs = this._getUnmanagedReturnDelayMs();
        this._unmanagedTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._unmanagedTimerId = null;

            const pending = this._pendingUnmanagedTargets
                ? this._pendingUnmanagedTargets.splice(0)
                : [];

            if (!this._workspaceManager || pending.length === 0) {
                return GLib.SOURCE_REMOVE;
            }

            try {
                const activeWorkspace = this._workspaceManager.getActiveWorkspace();
                let cleanupTarget = null;
                let protectedWorkspace = activeWorkspace;
                let activeCandidate = null;

                for (let i = 0; i < pending.length; i++) {
                    const item = pending[i];
                    const ws = item.targetWorkspace;
                    if (!ws || !this._workspaceManager.isWorkspaceValid(ws)) {
                        continue;
                    }

                    if (!this._workspaceManager.isWorkspaceEmpty(ws, null)) {
                        continue;
                    }

                    if (ws === activeWorkspace) {
                        if (!activeCandidate || (item.originalWorkspace && !activeCandidate.originalWorkspace)) {
                            activeCandidate = item;
                        }
                    } else if (!cleanupTarget) {
                        cleanupTarget = ws;
                    }
                }

                if (activeCandidate && !this._isOverlayOpen()) {
                    const ws = activeCandidate.targetWorkspace;
                    let returnWs = null;
                    if (
                        activeCandidate.originalWorkspace &&
                        activeCandidate.originalWorkspace !== ws &&
                        this._workspaceManager.isWorkspaceValid(activeCandidate.originalWorkspace)
                    ) {
                        returnWs = activeCandidate.originalWorkspace;
                    } else if (
                        this._workspaceManager.isExtensionWorkspace(ws) &&
                        this._settingsManager &&
                        this._settingsManager.removeEmptyWorkspace &&
                        !this._settingsManager.isDynamicWorkspacesEnabled()
                    ) {
                        returnWs = this._workspaceManager.getFallbackWorkspace(ws, activeCandidate.originalWorkspace);
                    }

                    if (returnWs) {
                        this._workspaceManager.activateWorkspace(returnWs);
                        this._lastActiveWorkspace = returnWs;
                        cleanupTarget = ws;
                        protectedWorkspace = returnWs;
                    }
                } else if (activeCandidate && !cleanupTarget) {
                    cleanupTarget = activeCandidate.targetWorkspace;
                }

                if (cleanupTarget) {
                    this._scheduleWorkspaceCleanup(cleanupTarget, protectedWorkspace);
                }
            } catch (e) {
                global.logError(`${this._uuid}: Error cleaning up workspace on window close: ${e}`);
            }

            return GLib.SOURCE_REMOVE;
        });
    }

    _detachWindowEntry(metaWindow, entry) {
        if (entry.debounceId) {
            GLib.source_remove(entry.debounceId);
            entry.debounceId = null;
        }

        if (entry.signals && entry.signals.length > 0) {
            for (let i = 0; i < entry.signals.length; i++) {
                try {
                    metaWindow.disconnect(entry.signals[i]);
                } catch (e) {
                    // Window may already be disposed by Muffin
                }
            }
            entry.signals = [];
        }
    }

    destroy() {
        if (this._windowCreatedSignalId) {
            try {
                global.display.disconnect(this._windowCreatedSignalId);
            } catch (e) {
                global.logError(`${this._uuid}: Error disconnecting window-created signal: ${e}`);
            }
            this._windowCreatedSignalId = null;
        }

        const wsManager = this._getWorkspaceManager();
        if (wsManager && this._activeWsChangedSignalId) {
            try {
                wsManager.disconnect(this._activeWsChangedSignalId);
            } catch (e) {
                global.logError(`${this._uuid}: Error disconnecting active-workspace-changed signal: ${e}`);
            }
            this._activeWsChangedSignalId = null;
        }

        if (Main.overview && this._overviewHiddenSignalId) {
            try {
                Main.overview.disconnect(this._overviewHiddenSignalId);
            } catch (e) {}
            this._overviewHiddenSignalId = null;
        }

        if (Main.expo && this._expoHiddenSignalId) {
            try {
                Main.expo.disconnect(this._expoHiddenSignalId);
            } catch (e) {}
            this._expoHiddenSignalId = null;
        }

        if (this._cleanupTimerId) {
            GLib.source_remove(this._cleanupTimerId);
            this._cleanupTimerId = null;
        }

        if (this._unmanagedTimerId) {
            GLib.source_remove(this._unmanagedTimerId);
            this._unmanagedTimerId = null;
        }

        if (this._pendingUnmanagedTargets) {
            this._pendingUnmanagedTargets = [];
        }
        this._pendingCleanupTarget = null;
        this._pendingProtectedWorkspace = null;

        if (this._trackedWindows) {
            for (const [metaWindow, entry] of this._trackedWindows.entries()) {
                this._detachWindowEntry(metaWindow, entry);
            }
            this._trackedWindows.clear();
            this._trackedWindows = null;
        }

        this._lastActiveWorkspace = null;
        this._settingsManager = null;
        this._workspaceManager = null;
    }
};
