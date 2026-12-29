"use strict";
// appCatalog.js - The installed application catalog, shared by the grid and search.
// It is cached until Cinnamon reports an installation change and released on disable.
const Cinnamon = imports.gi.Cinnamon;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const AppSearch = Extension.appSearch;
const AppUsage = Extension.appUsage;
const AppActions = Extension.appActions;
const AppIcons = Extension.appIcons;
let _catalogAppSystem = null;
let _catalogChangedId = 0;
let _appCatalogCache = null;
let _searchCatalogCache = null;
const _catalogListeners = new Set();
function _ensureCatalogInvalidation() {
    if (_catalogAppSystem)
        return _catalogAppSystem;
    _catalogAppSystem = Cinnamon.AppSystem.get_default();
    try {
        _catalogChangedId = _catalogAppSystem.connect('installed-changed', () => {
            _appCatalogCache = null;
            _searchCatalogCache = null;
            for (const changed of _catalogListeners) {
                try {
                    changed();
                }
                catch (error) {
                    global.logError('Modern Overview: catalog refresh failed', error);
                }
            }
        });
    }
    catch (e) { }
    return _catalogAppSystem;
}
var watchAppCatalog = function watchAppCatalog(changed) {
    _ensureCatalogInvalidation();
    _catalogListeners.add(changed);
    return () => { _catalogListeners.delete(changed); };
};
// The catalog outlives individual grid views, but never the enabled extension.
var releaseAppCatalog = function releaseAppCatalog() {
    AppUsage.releaseAppUsage();
    AppActions.cancelAppDrops();
    const system = _catalogAppSystem;
    const signalId = _catalogChangedId;
    _catalogAppSystem = null;
    _catalogChangedId = 0;
    _catalogListeners.clear();
    _appCatalogCache = null;
    _searchCatalogCache = null;
    AppSearch.forgetDirectMatches();
    AppIcons.releaseIconTheme();
    if (system && signalId) {
        try {
            system.disconnect(signalId);
        }
        catch (error) {
            global.logWarning('Modern Overview: catalog cleanup failed: ' + String(error));
        }
    }
};
function _buildAppCatalog() {
    const entries = [];
    try {
        let appSystem = _ensureCatalogInvalidation();
        let CMenu = imports.gi.CMenu;
        let tree = appSystem.get_tree();
        let root = tree ? tree.get_root_directory() : null;
        let seenIds = new Set();
        let processDir = (dir) => {
            if (!dir || dir.get_is_nodisplay())
                return;
            let iter = dir.iter();
            let nextType;
            while ((nextType = iter.next()) !== CMenu.TreeItemType.INVALID) {
                if (nextType === CMenu.TreeItemType.ENTRY) {
                    let entry = iter.get_entry();
                    let desktopId = entry
                        ? entry.get_desktop_file_id()
                        : null;
                    let app = desktopId
                        ? appSystem.lookup_app(desktopId)
                        : null;
                    if (!app || app.get_nodisplay())
                        continue;
                    const id = app.get_id();
                    if (seenIds.has(id))
                        continue;
                    entries.push({
                        app,
                        displayName: AppSearch.singleLine(app.get_name(), 160),
                        desktopId: AppSearch.singleLine(id, 240)
                    });
                    seenIds.add(id);
                }
                else if (nextType === CMenu.TreeItemType.DIRECTORY) {
                    processDir(iter.get_directory());
                }
            }
        };
        processDir(root);
        entries.sort((a, b) => a.displayName.localeCompare(b.displayName));
    }
    catch (e) {
        global.logError('AppGrid catalog failed', e);
    }
    return entries;
}
function _getAppCatalog(includeSearchMetadata = true) {
    _appCatalogCache ??= _buildAppCatalog();
    if (!includeSearchMetadata)
        return _appCatalogCache.slice();
    // Apps only needs names and app handles. Read descriptions and build the
    // search index when a query first needs it.
    _searchCatalogCache ??= _appCatalogCache.map(({ app, displayName, desktopId }) => {
        let description = '';
        let keywords = '';
        try {
            description = app.get_description() || '';
        }
        catch (e) { }
        try {
            keywords = app.get_keywords?.() || '';
        }
        catch (e) { }
        try {
            const genericName = app.get_app_info?.()?.get_generic_name?.() || '';
            if (genericName)
                keywords = keywords ? `${keywords}, ${genericName}` : genericName;
        }
        catch (e) { }
        return { ...AppSearch.buildAppSearchMetadata(displayName, description, keywords, desktopId), app };
    });
    return _searchCatalogCache.slice();
}
var getAppCatalog = _getAppCatalog;
