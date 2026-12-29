"use strict";
// appIcons.js - Application icons validated against the current icon theme.
const Gtk = imports.gi.Gtk;
const St = imports.gi.St;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const Lifecycle = Extension.lifecycle;
let _windowFocusIconName = null;
let _iconTheme = null;
let _iconThemeChangedId = 0;
const _iconLookupCache = new Map();
function _resetIconLookupCache() {
    _iconLookupCache.clear();
    _windowFocusIconName = null;
}
function _getTrackedIconTheme() {
    let theme = Gtk.IconTheme.get_default();
    if (theme === _iconTheme)
        return theme;
    if (_iconTheme && _iconThemeChangedId) {
        Lifecycle.disconnect(_iconTheme, _iconThemeChangedId);
    }
    _iconTheme = theme || null;
    _iconThemeChangedId = 0;
    _resetIconLookupCache();
    if (_iconTheme && typeof _iconTheme.connect === 'function') {
        try {
            _iconThemeChangedId = _iconTheme.connect('changed', () => {
                _resetIconLookupCache();
            });
        }
        catch (e) { }
    }
    return theme;
}
function _themeIconExists(theme, name, size) {
    if (!name)
        return false;
    const key = String(size) + '\u0000' + name;
    if (_iconLookupCache.has(key))
        return _iconLookupCache.get(key) === true;
    let exists = false;
    try {
        exists = !!theme.lookup_icon(name, size, 0);
    }
    catch (e) { }
    _iconLookupCache.set(key, exists);
    return exists;
}
function _getWindowFocusIconName() {
    if (_windowFocusIconName)
        return _windowFocusIconName;
    let candidates = [
        'focus-windows-symbolic',
        'preferences-system-windows-symbolic',
        'preferences-system-windows',
        'window-new-symbolic',
        'application-x-executable-symbolic'
    ];
    try {
        let theme = _getTrackedIconTheme();
        if (theme) {
            for (let i = 0; i < candidates.length; i++) {
                if (_themeIconExists(theme, candidates[i], 24)) {
                    _windowFocusIconName = candidates[i];
                    return _windowFocusIconName;
                }
            }
        }
    }
    catch (e) { }
    _windowFocusIconName = 'application-x-executable-symbolic';
    return _windowFocusIconName;
}
function _createGenericAppIcon(size) {
    return new St.Icon({
        icon_name: 'application-x-executable',
        icon_size: size,
        icon_type: St.IconType.FULLCOLOR
    });
}
function _themedIconIsMissing(icon, size) {
    if (!(icon instanceof St.Icon) || typeof icon.get_gicon !== 'function')
        return false;
    try {
        return _gIconIsMissing(icon.get_gicon(), Number(icon.icon_size) || size);
    }
    catch (e) {
        // If this Cinnamon/Gtk combination cannot introspect the icon, keep the
        // actor returned by Cinnamon instead of incorrectly replacing it.
        return false;
    }
}
function _gIconIsMissing(gicon, size) {
    // FileIcon and other GIcon implementations are resolved by St itself.
    // GThemedIcon exposes candidate names, which we can validate before a
    // blank actor reaches the grid/search results.
    if (!gicon || typeof gicon.get_names !== 'function')
        return false;
    let names = Array.from(gicon.get_names() || []);
    if (names.length === 0)
        return true;
    let iconTheme = _getTrackedIconTheme();
    if (!iconTheme || typeof iconTheme.lookup_icon !== 'function')
        return false;
    let lookupSize = Math.max(1, Math.round(size));
    for (let i = 0; i < names.length; i++) {
        if (names[i] && _themeIconExists(iconTheme, names[i], lookupSize))
            return false;
    }
    return true;
}
var createAppIcon = function createAppIcon(app, size) {
    try {
        if (app && typeof app.create_icon_texture === 'function') {
            let icon = app.create_icon_texture(size);
            if (icon && !_themedIconIsMissing(icon, size))
                return icon;
            // The actor has not been parented yet, so it is safe to dispose it
            // before substituting Cinnamon's conventional generic app icon.
            if (icon && typeof icon.destroy === 'function')
                icon.destroy();
        }
    }
    catch (e) { }
    return _createGenericAppIcon(size);
};
// Point an app icon already on stage at another app's icon. Replacing the
// actor instead costs a new St.Icon, its style and the old one's teardown
// (0.65 to 1.2 ms per search row on the test machine against about 0.25 ms).
// Returns false when only a new actor can show the app, such as an app
// without desktop metadata or with a missing themed icon.
var retargetAppIcon = function retargetAppIcon(icon, app, size) {
    if (!app || !(icon instanceof St.Icon) || typeof app.get_app_info !== 'function')
        return false;
    try {
        const gicon = (app.get_app_info()?.get_icon?.() ?? null);
        if (!gicon || _gIconIsMissing(gicon, size))
            return false;
        if (icon.icon_size !== size)
            icon.set_icon_size(size);
        if (icon.get_icon_type?.() !== St.IconType.FULLCOLOR)
            icon.set_icon_type?.(St.IconType.FULLCOLOR);
        icon.gicon = gicon;
        return true;
    }
    catch (e) {
        return false;
    }
};
var windowFocusIconName = _getWindowFocusIconName;
// The lookup cache and the icon theme signal outlive views, never the extension.
var releaseIconTheme = function releaseIconTheme() {
    _resetIconLookupCache();
    const iconTheme = _iconTheme;
    const iconThemeSignal = _iconThemeChangedId;
    _iconTheme = null;
    _iconThemeChangedId = 0;
    if (iconTheme && iconThemeSignal) {
        try {
            iconTheme.disconnect(iconThemeSignal);
        }
        catch (error) {
            global.logWarning('Modern Overview: icon theme cleanup failed: ' + String(error));
        }
    }
};
