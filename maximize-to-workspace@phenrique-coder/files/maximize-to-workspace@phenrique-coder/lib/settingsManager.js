const Cinnamon = imports.gi.Cinnamon;
const Gio = imports.gi.Gio;
const Settings = imports.ui.settings;

const MUFFIN_SCHEMA = 'org.cinnamon.muffin';
const CINNAMON_SCHEMA = 'org.cinnamon';

var SettingsManager = class SettingsManager {
    constructor(uuid, onChangedCallback) {
        this._uuid = uuid;
        this._onChangedCallback = onChangedCallback || null;
        this._syncingDynamic = false;
        this._syncingAltTab = false;
        this._muffinSettings = null;
        this._muffinDynamicSignalId = null;
        this._cinnamonSettings = null;
        this._cinnamonAltTabSignalId = null;

        this.workspaceStrategy = 'reuse-empty';
        this.dynamicWorkspaces = false;
        this.handleFullscreen = false;
        this.returnToOriginalWorkspace = true;
        this.removeEmptyWorkspace = true;
        this.primaryMonitorOnly = true;
        this.showWorkspacesInPanel = false;
        this.showTrayIcon = false;
        this.countMinimizedWindows = false;
        this.enableTwoStageSwipe = true;
        this.showWorkspaceBarInOverview = true;
        this.switchToNewWorkspaceOnAdd = false;
        this.enableSuperScrollWorkspace = true;
        this.showWorkspaceSwitchOsd = true;
        this.enableDoubleTapSuper = true;
        this.doubleTapSuperInterval = 450;
        this.enableOverviewScrollWorkspace = true;
        this.invertScrollDirection = false;
        this.wrapAroundWorkspaceScroll = false;
        this.switchWorkspaceShortcut = '<Super>Tab';
        this.switchWorkspacePrevShortcut = '<Shift><Super>Tab';
        this.toggleOverviewStageShortcut = '';
        this.altTabAllWorkspaces = false;
        this.appBlacklist = [];

        this._settings = new Settings.ExtensionSettings(this, this._uuid);

        this._settings.bind('workspaceStrategy', 'workspaceStrategy', this._onSettingChanged.bind(this));
        this._settings.bind('dynamicWorkspaces', 'dynamicWorkspaces', this._onDynamicWorkspacesSettingChanged.bind(this));
        this._settings.bind('handleFullscreen', 'handleFullscreen', this._onSettingChanged.bind(this));
        this._settings.bind('returnToOriginalWorkspace', 'returnToOriginalWorkspace', this._onSettingChanged.bind(this));
        this._settings.bind('removeEmptyWorkspace', 'removeEmptyWorkspace', this._onSettingChanged.bind(this));
        this._settings.bind('primaryMonitorOnly', 'primaryMonitorOnly', this._onSettingChanged.bind(this));
        this._settings.bind('showWorkspacesInPanel', 'showWorkspacesInPanel', this._onSettingChanged.bind(this));
        this._settings.bind('showTrayIcon', 'showTrayIcon', this._onSettingChanged.bind(this));
        this._settings.bind('countMinimizedWindows', 'countMinimizedWindows', this._onSettingChanged.bind(this));
        this._settings.bind('enableTwoStageSwipe', 'enableTwoStageSwipe', this._onSettingChanged.bind(this));
        this._settings.bind('showWorkspaceBarInOverview', 'showWorkspaceBarInOverview', this._onSettingChanged.bind(this));
        this._settings.bind('switchToNewWorkspaceOnAdd', 'switchToNewWorkspaceOnAdd', this._onSettingChanged.bind(this));
        this._settings.bind('enableSuperScrollWorkspace', 'enableSuperScrollWorkspace', this._onSettingChanged.bind(this));
        this._settings.bind('showWorkspaceSwitchOsd', 'showWorkspaceSwitchOsd', this._onSettingChanged.bind(this));
        this._settings.bind('enableDoubleTapSuper', 'enableDoubleTapSuper', this._onSettingChanged.bind(this));
        this._settings.bind('doubleTapSuperInterval', 'doubleTapSuperInterval', this._onSettingChanged.bind(this));
        this._settings.bind('enableOverviewScrollWorkspace', 'enableOverviewScrollWorkspace', this._onSettingChanged.bind(this));
        this._settings.bind('invertScrollDirection', 'invertScrollDirection', this._onSettingChanged.bind(this));
        this._settings.bind('wrapAroundWorkspaceScroll', 'wrapAroundWorkspaceScroll', this._onSettingChanged.bind(this));
        this._settings.bind('switchWorkspaceShortcut', 'switchWorkspaceShortcut', this._onSettingChanged.bind(this));
        this._settings.bind('switchWorkspacePrevShortcut', 'switchWorkspacePrevShortcut', this._onSettingChanged.bind(this));
        this._settings.bind('toggleOverviewStageShortcut', 'toggleOverviewStageShortcut', this._onSettingChanged.bind(this));
        this._settings.bind('altTabAllWorkspaces', 'altTabAllWorkspaces', this._onAltTabAllWorkspacesSettingChanged.bind(this));
        this._settings.bind('appBlacklist', 'appBlacklist', this._onSettingChanged.bind(this));

        this._initMuffinSettings();
        this._initCinnamonSettings();
    }

    _initMuffinSettings() {
        try {
            const schemaSource = Gio.SettingsSchemaSource.get_default();
            if (!schemaSource) {
                return;
            }
            const schema = schemaSource.lookup(MUFFIN_SCHEMA, true);
            if (!schema) {
                return;
            }

            this._muffinSettings = new Gio.Settings({ schema_id: MUFFIN_SCHEMA });

            if (schema.has_key('dynamic-workspaces')) {
                const currentDynamic = this._muffinSettings.get_boolean('dynamic-workspaces');
                if (Boolean(this.dynamicWorkspaces) !== currentDynamic) {
                    this._syncingDynamic = true;
                    try {
                        this._settings.setValue('dynamicWorkspaces', currentDynamic);
                    } finally {
                        this._syncingDynamic = false;
                    }
                }

                this._muffinDynamicSignalId = this._muffinSettings.connect(
                    'changed::dynamic-workspaces',
                    this._onMuffinDynamicChanged.bind(this)
                );
            }
        } catch (e) {
            global.logError(`${this._uuid}: Failed to initialize Muffin GSettings: ${e}`);
        }
    }

    _initCinnamonSettings() {
        try {
            const schemaSource = Gio.SettingsSchemaSource.get_default();
            if (!schemaSource) {
                return;
            }
            const schema = schemaSource.lookup(CINNAMON_SCHEMA, true);
            if (!schema) {
                return;
            }

            this._cinnamonSettings = new Gio.Settings({ schema_id: CINNAMON_SCHEMA });

            if (schema.has_key('alttab-switcher-show-all-workspaces')) {
                const currentVal = this._cinnamonSettings.get_boolean('alttab-switcher-show-all-workspaces');
                if (Boolean(this.altTabAllWorkspaces) !== currentVal) {
                    this._syncingAltTab = true;
                    try {
                        this._settings.setValue('altTabAllWorkspaces', currentVal);
                    } finally {
                        this._syncingAltTab = false;
                    }
                }

                this._cinnamonAltTabSignalId = this._cinnamonSettings.connect(
                    'changed::alttab-switcher-show-all-workspaces',
                    this._onCinnamonAltTabChanged.bind(this)
                );
            }
        } catch (e) {
            global.logError(`${this._uuid}: Failed to initialize Cinnamon GSettings: ${e}`);
        }
    }

    _onAltTabAllWorkspacesSettingChanged() {
        if (this._syncingAltTab || !this._cinnamonSettings) {
            return;
        }

        try {
            const desired = Boolean(this.altTabAllWorkspaces);
            const current = this._cinnamonSettings.get_boolean('alttab-switcher-show-all-workspaces');
            if (current !== desired) {
                this._syncingAltTab = true;
                try {
                    this._cinnamonSettings.set_boolean('alttab-switcher-show-all-workspaces', desired);
                } finally {
                    this._syncingAltTab = false;
                }
            }
        } catch (e) {
            global.logError(`${this._uuid}: Failed to update alttab-switcher-show-all-workspaces: ${e}`);
        }

        this._onSettingChanged();
    }

    _onCinnamonAltTabChanged() {
        if (this._syncingAltTab || !this._cinnamonSettings || !this._settings) {
            return;
        }

        try {
            const current = this._cinnamonSettings.get_boolean('alttab-switcher-show-all-workspaces');
            if (Boolean(this.altTabAllWorkspaces) !== current) {
                this._syncingAltTab = true;
                try {
                    this._settings.setValue('altTabAllWorkspaces', current);
                } finally {
                    this._syncingAltTab = false;
                }
            }
        } catch (e) {
            global.logError(`${this._uuid}: Failed to sync altTabAllWorkspaces from Cinnamon: ${e}`);
        }

        this._onSettingChanged();
    }

    _onSettingChanged() {
        if (this._onChangedCallback) {
            this._onChangedCallback();
        }
    }

    _onDynamicWorkspacesSettingChanged() {
        if (this._syncingDynamic || !this._muffinSettings) {
            return;
        }

        try {
            const desired = Boolean(this.dynamicWorkspaces);
            const current = this._muffinSettings.get_boolean('dynamic-workspaces');
            if (current !== desired) {
                this._syncingDynamic = true;
                try {
                    this._muffinSettings.set_boolean('dynamic-workspaces', desired);
                } finally {
                    this._syncingDynamic = false;
                }
            }
        } catch (e) {
            global.logError(`${this._uuid}: Failed to update Muffin dynamic-workspaces: ${e}`);
        }

        this._onSettingChanged();
    }

    _onMuffinDynamicChanged() {
        if (this._syncingDynamic || !this._muffinSettings || !this._settings) {
            return;
        }

        try {
            const current = this._muffinSettings.get_boolean('dynamic-workspaces');
            if (Boolean(this.dynamicWorkspaces) !== current) {
                this._syncingDynamic = true;
                try {
                    this._settings.setValue('dynamicWorkspaces', current);
                } finally {
                    this._syncingDynamic = false;
                }
            }
        } catch (e) {
            global.logError(`${this._uuid}: Failed to sync dynamicWorkspaces from Muffin: ${e}`);
        }

        this._onSettingChanged();
    }

    isDynamicWorkspacesEnabled() {
        if (this._muffinSettings) {
            try {
                return this._muffinSettings.get_boolean('dynamic-workspaces');
            } catch (e) {
                return Boolean(this.dynamicWorkspaces);
            }
        }
        return Boolean(this.dynamicWorkspaces);
    }

    isWorkspacesOnlyOnPrimary() {
        if (this._muffinSettings) {
            try {
                return this._muffinSettings.get_boolean('workspaces-only-on-primary');
            } catch (e) {
                return false;
            }
        }
        return false;
    }

    _collectWindowIdentifiers(metaWindow) {
        const ids = new Set();
        const addCandidate = (rawValue) => {
            if (!rawValue) {
                return;
            }
            let val = String(rawValue).trim().toLowerCase();
            if (!val) {
                return;
            }
            ids.add(val);
            if (val.endsWith('.desktop')) {
                val = val.slice(0, -8);
                if (val) {
                    ids.add(val);
                }
            }
            if (val.includes('.')) {
                const tail = val.split('.').pop();
                if (tail) {
                    ids.add(tail);
                }
            }
        };

        try {
            addCandidate(metaWindow.get_wm_class());
        } catch (e) {}

        try {
            addCandidate(metaWindow.get_wm_class_instance());
        } catch (e) {}

        try {
            if (typeof metaWindow.get_gtk_application_id === 'function') {
                addCandidate(metaWindow.get_gtk_application_id());
            }
        } catch (e) {}

        try {
            if (typeof metaWindow.get_sandboxed_app_id === 'function') {
                addCandidate(metaWindow.get_sandboxed_app_id());
            }
        } catch (e) {}

        try {
            const tracker = Cinnamon.WindowTracker.get_default();
            const app = tracker ? tracker.get_window_app(metaWindow) : null;
            if (app && typeof app.get_id === 'function') {
                addCandidate(app.get_id());
            }
        } catch (e) {}

        return ids;
    }

    isBlacklisted(metaWindow) {
        if (!metaWindow || !Array.isArray(this.appBlacklist) || this.appBlacklist.length === 0) {
            return false;
        }

        const windowIds = this._collectWindowIdentifiers(metaWindow);
        if (windowIds.size === 0) {
            return false;
        }

        for (let i = 0; i < this.appBlacklist.length; i++) {
            const item = this.appBlacklist[i];
            if (!item || item.enabled === false) {
                continue;
            }

            let target = String(item.wmClass || '').trim().toLowerCase();
            if (!target) {
                continue;
            }

            if (target.endsWith('.desktop')) {
                target = target.slice(0, -8);
            }

            if (target && windowIds.has(target)) {
                return true;
            }
        }

        return false;
    }

    destroy() {
        if (this._muffinSettings && this._muffinDynamicSignalId) {
            try {
                this._muffinSettings.disconnect(this._muffinDynamicSignalId);
            } catch (e) {
                global.logError(`${this._uuid}: Error disconnecting Muffin signal: ${e}`);
            }
            this._muffinDynamicSignalId = null;
        }

        this._muffinSettings = null;

        if (this._cinnamonSettings && this._cinnamonAltTabSignalId) {
            try {
                this._cinnamonSettings.disconnect(this._cinnamonAltTabSignalId);
            } catch (e) {
                global.logError(`${this._uuid}: Error disconnecting Cinnamon signal: ${e}`);
            }
            this._cinnamonAltTabSignalId = null;
        }

        this._cinnamonSettings = null;

        if (this._settings) {
            try {
                this._settings.finalize();
            } catch (e) {
                global.logError(`${this._uuid}: Error finalizing ExtensionSettings: ${e}`);
            }
            this._settings = null;
        }

        this._onChangedCallback = null;
    }
};
