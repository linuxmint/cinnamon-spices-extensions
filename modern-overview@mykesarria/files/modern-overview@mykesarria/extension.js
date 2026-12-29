"use strict";
// Cinnamon Modern Overview - extension entry point.
// Target: Cinnamon 6.6.x and 6.8.x.
const Main = imports.ui.main;
const Config = imports.misc.config;
const ShellGlobal = global;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
let _modernOverview = null;
let _panelBridge = null;
let _overviewBridge = null;
let _panelLauncherController = null;
let _enabled = false;
function _assertCompatibleRuntime() {
    const version = String(Config.PACKAGE_VERSION || '');
    if (!/^6\.[68](?:[.+~-]|$)/.test(version))
        throw new Error('Modern Overview supports Cinnamon 6.6.x and 6.8.x; found ' + (version || 'unknown') + '.');
    const { overview, panelManager, layoutManager } = Main;
    if (!overview || !Array.isArray(panelManager?.panels) || !layoutManager ||
        [overview.show, overview.hide, overview.toggle, overview.connect, overview.disconnect,
            overview.emit, Main.pushModal, Main.popModal, layoutManager.connect, layoutManager.disconnect]
            .some(method => typeof method !== 'function'))
        throw new Error('Modern Overview: Cinnamon shell APIs are unavailable');
    if (overview.visible || Main.expo?.visible)
        throw new Error('Close Cinnamon Overview/Expo before enabling Modern Overview');
}
var init = function init(_metadata) {
    if (typeof Extension.constants.initTranslations !== 'function' ||
        typeof Extension.constants.translate !== 'function') {
        throw new Error('Modern Overview loaded incompatible or cached modules. Reinstall the complete package, then log out and log in before enabling it.');
    }
    // Binding our own gettext domain does not change shell state or install hooks.
    Extension.constants.initTranslations(_metadata);
};
var enable = function enable() {
    if (_enabled)
        return;
    _assertCompatibleRuntime();
    try {
        _enableHooks();
    }
    catch (error) {
        disable();
        throw error;
    }
};
function _enableHooks() {
    _panelBridge = new Extension.panelBridge.PanelBridge();
    _panelBridge.enable();
    _modernOverview = new Extension.overview.Overview();
    _modernOverview.init();
    _overviewBridge = new Extension.overviewBridge.OverviewBridge(_modernOverview);
    _overviewBridge.enable();
    _panelLauncherController = new Extension.panelLauncher.PanelLauncherController(() => _modernOverview?.syncLightweightBackdrop());
    _panelLauncherController.enable();
    _enabled = true;
    Extension.constants.debugLog('[CMO][Extension] enabled runtime=' + String(Config.PACKAGE_VERSION || 'unknown'));
}
var disable = function disable() {
    if (!_enabled && !_modernOverview && !_panelBridge && !_overviewBridge && !_panelLauncherController)
        return;
    const debugWasEnabled = Extension.constants.isDebugEnabled();
    if (_panelLauncherController) {
        try {
            _panelLauncherController.disable();
        }
        catch (error) {
            ShellGlobal.logWarning('Modern Overview: panel launcher settings cleanup failed: ' + String(error));
        }
        _panelLauncherController = null;
    }
    // Keep the facade connected until the shell has received the close signals.
    if (_modernOverview) {
        try {
            _modernOverview.destroy();
        }
        catch (error) {
            ShellGlobal.logWarning('Modern Overview: actor cleanup failed: ' + String(error));
        }
        _modernOverview = null;
    }
    if (_overviewBridge) {
        try {
            _overviewBridge.disable();
        }
        catch (error) {
            ShellGlobal.logWarning('Modern Overview: facade restore failed: ' + String(error));
        }
        _overviewBridge = null;
    }
    if (_panelBridge) {
        try {
            _panelBridge.disable();
        }
        catch (error) {
            ShellGlobal.logWarning('Modern Overview: panel cleanup failed: ' + String(error));
        }
        _panelBridge = null;
    }
    Extension.appCatalog.releaseAppCatalog();
    Extension.theme.release();
    _enabled = false;
    Extension.constants.setDebugEnabled(false);
    if (debugWasEnabled)
        ShellGlobal.log('[CMO][Extension] disabled; stock Overview restored');
};
