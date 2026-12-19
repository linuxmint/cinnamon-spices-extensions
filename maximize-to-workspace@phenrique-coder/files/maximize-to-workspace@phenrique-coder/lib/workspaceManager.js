const Meta = imports.gi.Meta;
const Main = imports.ui.main;

var WorkspaceManager = class WorkspaceManager {
    constructor(uuid, settingsManager) {
        this._uuid = uuid;
        this._settingsManager = settingsManager;
    }

    _getWorkspaceManager() {
        return global.workspace_manager || global.screen;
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
        return wsManager.get_workspace_by_index(wsManager.n_workspaces - 1);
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

    removeWorkspaceIfEmpty(workspace, excludeWindow) {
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
            return false;
        }

        const wsManager = this._getWorkspaceManager();
        if (wsManager.n_workspaces <= 1) {
            return false;
        }

        if (!this.isWorkspaceEmpty(workspace, excludeWindow || null)) {
            return false;
        }

        Main._removeWorkspace(workspace);
        return true;
    }

    sweepEmptyWorkspaces(options) {
        if (!this._settingsManager || !this._settingsManager.removeEmptyWorkspace) {
            return;
        }

        if (this._settingsManager.isDynamicWorkspacesEnabled()) {
            return;
        }

        const includeActive = Boolean(options && options.includeActive);
        const excludeWindow = (options && options.excludeWindow) ? options.excludeWindow : null;
        const protectedWorkspace = (options && options.protectedWorkspace) ? options.protectedWorkspace : null;

        const wsManager = this._getWorkspaceManager();
        const activeWorkspace = wsManager.get_active_workspace();

        for (let i = wsManager.n_workspaces - 1; i >= 0; i--) {
            if (wsManager.n_workspaces <= 1) {
                break;
            }

            const ws = wsManager.get_workspace_by_index(i);
            if (!ws || ws === protectedWorkspace) {
                continue;
            }

            if (!includeActive && ws === activeWorkspace) {
                continue;
            }

            if (this.isWorkspaceEmpty(ws, excludeWindow)) {
                Main._removeWorkspace(ws);
            }
        }
    }

    destroy() {
        this._settingsManager = null;
    }
};
