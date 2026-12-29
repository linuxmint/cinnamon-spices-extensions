"use strict";
// searchPlaces.js - Places (home folders, bookmarks) search, and themed file and place icons.
const GLib = imports.gi.GLib;
const Gio = imports.gi.Gio;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const AppSearch = Extension.appSearch;
const _ = Extension.constants.translate;
const _singleLine = AppSearch.singleLine;
const _normalize = AppSearch.normalize;
const HOME_DIR = GLib.get_home_dir();
const MAX_PLACE_RESULTS = 4;
const PLACE_DIRECTORIES = [
    ['DIRECTORY_DESKTOP', 'user-desktop', 'desktop', () => _('Desktop')],
    ['DIRECTORY_DOCUMENTS', 'folder-documents', 'documents', () => _('Documents')],
    ['DIRECTORY_DOWNLOAD', 'folder-download', 'downloads', () => _('Downloads')],
    ['DIRECTORY_MUSIC', 'folder-music', 'music', () => _('Music')],
    ['DIRECTORY_PICTURES', 'folder-pictures', 'pictures', () => _('Pictures')],
    ['DIRECTORY_VIDEOS', 'folder-videos', 'videos', () => _('Videos')]
];
// Full-colour icons from the icon theme (Papirus, Mint-Y…), each with a
// generic and a symbolic fallback so a sparse theme still shows something.
// GIcons are tiny descriptors; St's texture cache loads each image once.
const _themedIcons = new Map();
function _themedIcon(names) {
    const key = names.join('|');
    let icon = _themedIcons.get(key);
    if (icon === undefined) {
        const all = [...names, ...names.map(name => name + '-symbolic')];
        try {
            icon = Gio.ThemedIcon?.new_from_names(all) ?? null;
        }
        catch (e) {
            icon = null;
        }
        _themedIcons.set(key, icon);
    }
    return icon;
}
function _fileTypeIcon(name, isDirectory) {
    if (isDirectory)
        return _themedIcon(['folder']);
    try {
        const [type] = Gio.content_type_guess?.(name, null) ?? [''];
        if (type) {
            let icon = _themedIcons.get('type:' + type);
            if (icon === undefined) {
                icon = Gio.content_type_get_icon?.(type) ?? null;
                _themedIcons.set('type:' + type, icon);
            }
            if (icon)
                return icon;
        }
    }
    catch (e) { }
    return _themedIcon(['text-x-generic']);
}
function _displayPath(path) {
    return path === HOME_DIR || path.startsWith(HOME_DIR + '/')
        ? '~' + path.slice(HOME_DIR.length) : path;
}
// Cinnamon's PlacesManager already watches the bookmarks file and the drives;
// its ids are the kind of place followed by the URI.
function _buildPlaceCatalog(bookmarks, mounts, trashFull = false) {
    const places = [];
    const seen = new Set();
    const add = (name, aliases, uri, path, icon, description, createIcon = null) => {
        name = _singleLine(name, 120);
        if (!name || !uri || seen.has(uri))
            return;
        seen.add(uri);
        const words = Array.from(new Set([name, ...aliases].map(_normalize).filter(Boolean)));
        places.push({ name, description: _singleLine(description, 512), uri, path, icon, createIcon, words });
    };
    const fileUri = (path) => {
        try {
            return Gio.File.new_for_path(path).get_uri();
        }
        catch (e) {
            return 'file://' + path;
        }
    };
    add(_('Home Folder'), ['home'], fileUri(HOME_DIR), HOME_DIR, 'user-home', '~');
    for (const [key, icon, alias, label] of PLACE_DIRECTORIES) {
        let path = null;
        try {
            path = GLib.get_user_special_dir(GLib.UserDirectory[key]);
        }
        catch (e) { }
        if (!path || path === HOME_DIR)
            continue;
        // The folder's own (localized) name leads; the UI name and the English
        // name still match when they differ ("Pictures" for "Imagens").
        add(GLib.path_get_basename(path), [label(), alias], fileUri(path), path, icon, _displayPath(path));
    }
    add(_('Trash'), ['trash', 'recycle bin'], 'trash:///', null, trashFull ? 'user-trash-full' : 'user-trash', _('Deleted files'));
    add(_('Computer'), ['computer'], 'computer:///', null, 'computer', _('Drives and volumes'));
    add(_('Network'), ['network'], 'network:///', null, 'network-workgroup', _('Network locations'));
    for (const place of [...bookmarks, ...mounts]) {
        const uri = place.id.slice(place.id.indexOf(':') + 1);
        if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(uri))
            continue;
        let path = null, base = '';
        try {
            const file = Gio.File.new_for_uri(uri);
            path = file.get_path();
            base = file.get_basename?.() || '';
        }
        catch (e) { }
        add(place.name || base, [base], uri, path, path ? 'folder' : 'folder-remote', path ? _displayPath(path) : uri, size => place.iconFactory(size));
    }
    return places;
}
// Whole name or alias first, then a name that starts with the query, then a
// word inside it. The shown name matches from two characters; aliases and
// inner words need three, so "re" does not offer Trash through "recycle bin".
function _scorePlace(place, query) {
    const q = _normalize(query).trim();
    if (q.length < 2)
        return null;
    let best = null;
    place.words.forEach((word, index) => {
        if (index > 0 && q.length < 3)
            return;
        const bonus = index === 0 ? 5 : 0;
        let score = null;
        if (word === q)
            score = 300;
        else if (word.startsWith(q))
            score = 200;
        else if (q.length >= 3 && word.split(/[\s._-]+/).some(part => part.startsWith(q)))
            score = 120;
        if (score !== null && (best === null || score + bonus > best))
            best = score + bonus;
    });
    return best;
}
var findPlaceMatches = function findPlaceMatches(places, query, limit = MAX_PLACE_RESULTS) {
    return places
        .map((place, order) => ({ place, order, score: _scorePlace(place, query) }))
        .filter(item => item.score !== null)
        .sort((a, b) => (b.score - a.score) || (a.order - b.order))
        .slice(0, limit)
        .map(item => item.place);
};
var themedIcon = _themedIcon;
var fileTypeIcon = _fileTypeIcon;
var buildPlaceCatalog = _buildPlaceCatalog;
