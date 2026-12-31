const Gettext = imports.gettext;
const GLib = imports.gi.GLib;

const UUID = 'maximize-to-workspace@phenrique-coder';
const ExtensionRootImporter = imports.ui.extensionSystem.extensions[UUID];
if (ExtensionRootImporter && typeof ExtensionRootImporter.clearCache === 'function') {
    try {
        ExtensionRootImporter.clearCache('lib');
    } catch (e) {}
}
const LocalLib = ExtensionRootImporter.lib;
const LIB_MODULES = [
    'settingsManager',
    'workspaceManager',
    'windowTracker',
    'gestureManager',
    'overviewWorkspaceBar',
    'workspaceSwitchOsd',
    'inputNavigationManager',
    'panelIndicatorManager'
];
if (LocalLib && typeof LocalLib.clearCache === 'function') {
    for (let i = 0; i < LIB_MODULES.length; i++) {
        try {
            LocalLib.clearCache(LIB_MODULES[i]);
        } catch (e) {}
    }
}
const { SettingsManager } = LocalLib.settingsManager;
const { WorkspaceManager } = LocalLib.workspaceManager;
const { WindowTracker } = LocalLib.windowTracker;
const { TwoStageGestureManager } = LocalLib.gestureManager;
const { OverviewWorkspaceBar } = LocalLib.overviewWorkspaceBar;
const { WorkspaceSwitchOsd } = LocalLib.workspaceSwitchOsd;
const { InputNavigationManager } = LocalLib.inputNavigationManager;
const { PanelIndicatorManager } = LocalLib.panelIndicatorManager;

Gettext.bindtextdomain(UUID, GLib.get_home_dir() + '/.local/share/locale');

function _(str) {
    return Gettext.dgettext(UUID, str);
}

let extensionInstance = null;

class MaximizeToWorkspaceExtension {
    constructor(metadata) {
        this._uuid = (metadata && metadata.uuid) ? metadata.uuid : UUID;
        this._path = (metadata && metadata.path)
            ? metadata.path
            : GLib.get_home_dir() + '/.local/share/cinnamon/extensions/' + this._uuid;
        this._settingsManager = null;
        this._workspaceManager = null;
        this._windowTracker = null;
        this._gestureManager = null;
        this._overviewWorkspaceBar = null;
        this._workspaceSwitchOsd = null;
        this._inputNavigationManager = null;
        this._panelIndicatorManager = null;
    }

    enable() {
        if (this._windowTracker) {
            return;
        }

        this._settingsManager = new SettingsManager(this._uuid, () => {
            if (this._inputNavigationManager) {
                this._inputNavigationManager.onSettingsChanged();
            }
            if (this._panelIndicatorManager) {
                this._panelIndicatorManager.onSettingsChanged();
            }
        });
        this._workspaceManager = new WorkspaceManager(this._uuid, this._settingsManager);
        this._windowTracker = new WindowTracker(
            this._uuid,
            this._settingsManager,
            this._workspaceManager
        );
        this._gestureManager = new TwoStageGestureManager(this._uuid, this._settingsManager);
        this._overviewWorkspaceBar = new OverviewWorkspaceBar(
            this._uuid,
            this._settingsManager,
            this._workspaceManager,
            this._gestureManager,
            _
        );
        this._workspaceSwitchOsd = new WorkspaceSwitchOsd(
            this._uuid,
            this._settingsManager,
            _
        );
        this._inputNavigationManager = new InputNavigationManager(
            this._uuid,
            this._path,
            this._settingsManager,
            this._gestureManager,
            this._workspaceSwitchOsd
        );
        this._panelIndicatorManager = new PanelIndicatorManager(
            this._uuid,
            this._path,
            this._settingsManager,
            this._workspaceManager,
            this._gestureManager,
            _
        );
    }

    disable() {
        if (this._panelIndicatorManager) {
            this._panelIndicatorManager.destroy();
            this._panelIndicatorManager = null;
        }

        if (this._inputNavigationManager) {
            this._inputNavigationManager.destroy();
            this._inputNavigationManager = null;
        }

        if (this._workspaceSwitchOsd) {
            this._workspaceSwitchOsd.destroy();
            this._workspaceSwitchOsd = null;
        }

        if (this._overviewWorkspaceBar) {
            this._overviewWorkspaceBar.destroy();
            this._overviewWorkspaceBar = null;
        }

        if (this._gestureManager) {
            this._gestureManager.destroy();
            this._gestureManager = null;
        }

        if (this._windowTracker) {
            this._windowTracker.destroy();
            this._windowTracker = null;
        }

        if (this._workspaceManager) {
            this._workspaceManager.destroy();
            this._workspaceManager = null;
        }

        if (this._settingsManager) {
            this._settingsManager.destroy();
            this._settingsManager = null;
        }
    }
}

function init(metadata) {
    extensionInstance = new MaximizeToWorkspaceExtension(metadata);
}

function enable() {
    if (!extensionInstance) {
        extensionInstance = new MaximizeToWorkspaceExtension({ uuid: UUID });
    }
    extensionInstance.enable();
}

function disable() {
    if (extensionInstance) {
        extensionInstance.disable();
    }
}
