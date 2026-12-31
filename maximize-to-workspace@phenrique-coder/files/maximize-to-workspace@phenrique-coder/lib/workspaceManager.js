const Meta = imports.gi.Meta;
const Main = imports.ui.main;

var WorkspaceManager = class WorkspaceManager {
    constructor(uuid, settingsManager) {
        this._uuid = uuid;
        this._settingsManager = settingsManager;
        this._createdWorkspaces = new Set();
    }

    _getWorkspaceManager() {
        return global.workspace_manager || global.screen;
    }

    isWaylandCompositor() {
        try {
            return typeof Meta.is_wayland_compositor === 'function' && Boolean(Meta.is_wayland_compositor());
        } catch (e) {
            return false;
        }
    }

    isExtensionWorkspace(workspace) {
        return Boolean(workspace && this._createdWorkspaces && this._createdWorkspaces.has(workspace));
    }

    hasCreatedWorkspaces() {
        return Boolean(this._createdWorkspaces && this._createdWorkspaces.size > 0);
    }

    untrackWorkspace(workspace) {
        if (workspace && this._createdWorkspaces) {
            this._createdWorkspaces.delete(workspace);
        }
    }

    getFallbackWorkspace(workspace, preferredWorkspace) {
        if (preferredWorkspace && preferredWorkspace !== workspace && this.isWorkspaceValid(preferredWorkspace)) {
            return preferredWorkspace;
        }

        const wsManager = this._getWorkspaceManager();
        if (!wsManager || wsManager.n_workspaces <= 1) {
            return null;
        }

        let index = -1;
        for (let i = 0; i < wsManager.n_workspaces; i++) {
            if (wsManager.get_workspace_by_index(i) === workspace) {
                index = i;
                break;
            }
        }

        if (index > 0) {
            const prevWs = wsManager.get_workspace_by_index(index - 1);
            if (prevWs && prevWs !== workspace) {
                return prevWs;
            }
        }

        if (index >= 0 && index + 1 < wsManager.n_workspaces) {
            const nextWs = wsManager.get_workspace_by_index(index + 1);
            if (nextWs && nextWs !== workspace) {
                return nextWs;
            }
        }

        for (let i = 0; i < wsManager.n_workspaces; i++) {
            const candidate = wsManager.get_workspace_by_index(i);
            if (candidate && candidate !== workspace) {
                return candidate;
            }
        }

        return null;
    }

    isEligibleWindow(metaWindow) {
        if (!metaWindow) {
            return false;
        }

        if (metaWindow.get_window_type() !== Meta.WindowType.NORMAL) {
            return false;
        }

        if (metaWindow.is_on_all_workspaces() || metaWindow.is_skip_taskbar()) {
            return false;
        }

        if (metaWindow.get_transient_for()) {
            return false;
        }

        return true;
    }

    hasOtherWindows(workspace, excludeWindow, monitorIndex) {
        if (!workspace) {
            return false;
        }

        const countMinimized = Boolean(this._settingsManager && this._settingsManager.countMinimizedWindows);
        const windows = workspace.list_windows();

        for (let i = 0; i < windows.length; i++) {
            const win = windows[i];
            if (!win || win === excludeWindow) {
                continue;
            }

            if (!this.isEligibleWindow(win)) {
                continue;
            }

            if (!countMinimized && win.minimized) {
                continue;
            }

            if (monitorIndex !== null && monitorIndex !== undefined && win.get_monitor() !== monitorIndex) {
                continue;
            }

            return true;
        }

        return false;
    }

    isWorkspaceEmpty(workspace, excludeWindow) {
        if (!workspace) {
            return true;
        }

        const windows = workspace.list_windows();
        for (let i = 0; i < windows.length; i++) {
            const win = windows[i];
            if (!win || win === excludeWindow) {
                continue;
            }

            if (this.isEligibleWindow(win)) {
                return false;
            }
        }

        return true;
    }

    isWorkspaceValid(workspace) {
        if (!workspace) {
            return false;
        }

        const wsManager = this._getWorkspaceManager();
        for (let i = 0; i < wsManager.n_workspaces; i++) {
            if (wsManager.get_workspace_by_index(i) === workspace) {
                return true;
            }
        }

        return false;
    }

    getWorkspaceByIndex(index) {
        if (typeof index !== 'number' || index < 0) {
            return null;
        }

        const wsManager = this._getWorkspaceManager();
        if (index >= wsManager.n_workspaces) {
            return null;
        }

        return wsManager.get_workspace_by_index(index);
    }

    findOrCreateTargetWorkspace(currentWorkspace) {
        const wsManager = this._getWorkspaceManager();
        const dynamicEnabled = this._settingsManager.isDynamicWorkspacesEnabled();
        const strategy = this._settingsManager.workspaceStrategy || 'reuse-empty';

        if (strategy === 'reuse-empty') {
            for (let i = 0; i < wsManager.n_workspaces; i++) {
                const candidate = wsManager.get_workspace_by_index(i);
                if (candidate && candidate !== currentWorkspace && this.isWorkspaceEmpty(candidate, null)) {
                    return candidate;
                }
            }
        }

        if (dynamicEnabled) {
            const lastWs = wsManager.get_workspace_by_index(wsManager.n_workspaces - 1);
            if (lastWs && lastWs !== currentWorkspace && this.isWorkspaceEmpty(lastWs, null)) {
                return lastWs;
            }

            wsManager.append_new_workspace(false, global.get_current_time());
            return wsManager.get_workspace_by_index(wsManager.n_workspaces - 1);
        }

        Main._addWorkspace();
        const newWs = wsManager.get_workspace_by_index(wsManager.n_workspaces - 1);
        if (newWs && this._createdWorkspaces) {
            this._createdWorkspaces.add(newWs);
        }
        return newWs;
    }

    moveWindowToWorkspace(metaWindow, targetWorkspace, activate) {
        if (!metaWindow || !targetWorkspace || !this.isWorkspaceValid(targetWorkspace)) {
            return false;
        }

        const timestamp = global.get_current_time();
        metaWindow.change_workspace(targetWorkspace);

        if (activate) {
            targetWorkspace.activate_with_focus(metaWindow, timestamp);
        }

        return true;
    }

    activateWorkspace(workspace) {
        if (!workspace || !this.isWorkspaceValid(workspace)) {
            return false;
        }

        workspace.activate(global.get_current_time());
        return true;
    }

    getActiveWorkspace() {
        const wsManager = this._getWorkspaceManager();
        return wsManager.get_active_workspace();
    }

    removeWorkspaceIfEmpty(workspace, excludeWindow, preferredFallback) {
        if (!workspace || !this._settingsManager) {
            return false;
        }

        if (!this._settingsManager.removeEmptyWorkspace) {
            return false;
        }

        if (this._settingsManager.isDynamicWorkspacesEnabled()) {
            return false;
        }

        if (!this.isWorkspaceValid(workspace)) {
            this.untrackWorkspace(workspace);
            return false;
        }

        if (!this.isExtensionWorkspace(workspace)) {
            return false;
        }

        const wsManager = this._getWorkspaceManager();
        if (!wsManager || wsManager.n_workspaces <= 1) {
            return false;
        }

        if (!this.isWorkspaceEmpty(workspace, excludeWindow || null)) {
            return false;
        }

        if (workspace === wsManager.get_active_workspace()) {
            const fallbackWs = this.getFallbackWorkspace(workspace, preferredFallback);
            if (fallbackWs) {
                this.activateWorkspace(fallbackWs);
            }
            return false;
        }

        this.untrackWorkspace(workspace);
        Main._removeWorkspace(workspace);
        return true;
    }

    sweepEmptyWorkspaces(options) {
        if (!this._settingsManager || !this._settingsManager.removeEmptyWorkspace) {
            return false;
        }

        if (this._settingsManager.isDynamicWorkspacesEnabled()) {
            return false;
        }

        if (!this._createdWorkspaces || this._createdWorkspaces.size === 0) {
            return false;
        }

        const excludeWindow = (options && options.excludeWindow) ? options.excludeWindow : null;
        const protectedWorkspace = (options && options.protectedWorkspace) ? options.protectedWorkspace : null;

        const wsManager = this._getWorkspaceManager();
        if (!wsManager || wsManager.n_workspaces <= 1) {
            return false;
        }

        for (const trackedWs of Array.from(this._createdWorkspaces)) {
            if (!this.isWorkspaceValid(trackedWs)) {
                this._createdWorkspaces.delete(trackedWs);
            }
        }

        const activeWorkspace = wsManager.get_active_workspace();

        for (let i = wsManager.n_workspaces - 1; i >= 0; i--) {
            if (wsManager.n_workspaces <= 1) {
                break;
            }

            const ws = wsManager.get_workspace_by_index(i);
            if (!ws || ws === protectedWorkspace || ws === activeWorkspace) {
                continue;
            }

            if (!this._createdWorkspaces.has(ws)) {
                continue;
            }

            if (this.isWorkspaceEmpty(ws, excludeWindow)) {
                this._createdWorkspaces.delete(ws);
                Main._removeWorkspace(ws);
                return true;
            }
        }

        return false;
    }

    destroy() {
        if (this._createdWorkspaces) {
            this._createdWorkspaces.clear();
            this._createdWorkspaces = null;
        }

        this._settingsManager = null;
    }
};
