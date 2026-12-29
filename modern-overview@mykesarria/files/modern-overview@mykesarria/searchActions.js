"use strict";
// searchActions.js - What search results do: open URIs and files, copy text, open-with and folder actions.
const GLib = imports.gi.GLib;
const Gio = imports.gi.Gio;
const St = imports.gi.St;
const Main = imports.ui.main;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const AppSearch = Extension.appSearch;
const _ = Extension.constants.translate;
const _singleLine = AppSearch.singleLine;
const SearchFiles = Extension.searchFiles;
function _looksLikeExplicitUri(value) {
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(String(value || '').trim());
}
function _getWebUri(query) {
    // An ellipsis marks an address that was cut, here or where it was copied.
    if (/[\s…]/.test(query))
        return '';
    if (/^https?:\/\/[^/?#]+(?:[/?#]\S*)?$/i.test(query))
        return query;
    const localHost = /^localhost(?::(\d+))?(?:[/?#]\S*)?$/i.exec(query);
    if (localHost && (!localHost[1] || Number(localHost[1]) <= 65535))
        return 'http://' + query;
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::(\d+))?(?:[/?#]\S*)?$/.exec(query);
    if (ipv4) {
        const octetsValid = [ipv4[1], ipv4[2], ipv4[3], ipv4[4]].every(part => Number(part) <= 255);
        if (!octetsValid || (ipv4[5] && Number(ipv4[5]) > 65535))
            return '';
        return 'http://' + query;
    }
    if (!/^www\./i.test(query) && !/[/?#:]/.test(query)) {
        const dot = query.lastIndexOf('.');
        if (dot > 0 && SearchFiles.COMMON_FILE_EXTENSIONS.has(query.slice(dot + 1).toLowerCase()))
            return '';
    }
    let domain = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:[a-z]{2,}|xn--[a-z0-9]+(?:-[a-z0-9]+)*)(?::(\d+))?(?:[/?#]\S*)?$/i.exec(query);
    return domain && (!domain[1] || Number(domain[1]) <= 65535)
        ? 'https://' + query
        : '';
}
// ── Context actions for files and places ───────────────────────────────
// Built only when a menu opens; nothing here runs while typing.
// Finding the default application reads the file's type; on a slow disk or a
// network folder that must not hold the compositor.
function _launchUri(uri) {
    // A URI never starts with "-", which xdg-open would take for an option.
    const fallback = () => { imports.misc.util.spawn(['xdg-open', uri]); };
    try {
        const context = global.create_app_launch_context();
        if (Gio.AppInfo?.launch_default_for_uri_async && Gio.AppInfo.launch_default_for_uri_finish) {
            Gio.AppInfo.launch_default_for_uri_async(uri, context, null, (_source, result) => {
                try {
                    Gio.AppInfo?.launch_default_for_uri_finish?.(result);
                }
                catch (e) {
                    fallback();
                }
            });
        }
        else {
            Gio.app_info_launch_default_for_uri(uri, context);
        }
    }
    catch (e) {
        fallback();
    }
}
function _copyText(text) {
    try {
        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
    }
    catch (e) {
        global.logError('SearchResults clipboard failed', e);
    }
}
// org.freedesktop.FileManager1 is what Nemo (and Nautilus, Thunar…) implement
// to open a folder with an item selected, or its properties dialog.
function _fileManagerCall(method, uri, fallback) {
    try {
        if (!Gio.DBus || !GLib.Variant)
            throw new Error('no D-Bus');
        Gio.DBus.session.call('org.freedesktop.FileManager1', '/org/freedesktop/FileManager1', 'org.freedesktop.FileManager1', method, new GLib.Variant('(ass)', [[uri], '']), null, Gio.DBusCallFlags?.NONE ?? 0, 5000, null, (connection, result) => {
            try {
                connection.call_finish(result);
            }
            catch (e) {
                fallback?.();
            }
        });
    }
    catch (e) {
        fallback?.();
    }
}
function _openTerminalAt(directory) {
    let exec = 'x-terminal-emulator';
    try {
        const value = new Gio.Settings({ schema_id: 'org.cinnamon.desktop.default-applications.terminal' }).get_string('exec');
        if (value && /^[\w.+\/-]+$/.test(value))
            exec = value;
    }
    catch (e) { }
    try {
        GLib.spawn_async?.(directory, [exec], null, GLib.SpawnFlags?.SEARCH_PATH ?? 4, null);
    }
    catch (e) {
        global.logError('SearchResults terminal launch failed', e);
    }
}
// The type of a file, from its name as file managers do first. When the name
// says nothing certain (no or unknown extension) the file itself is asked, off
// the main thread; the returned reader gives the best answer known so far.
function _contentTypeReader(path, name) {
    let [type, uncertain] = Gio.content_type_guess?.(name, null) ?? ['', true];
    if (uncertain || !type || type === 'application/octet-stream') {
        try {
            Gio.File.new_for_path(path).query_info_async('standard::content-type', 0, GLib.PRIORITY_LOW, new Gio.Cancellable(), (source, result) => {
                try {
                    type = source.query_info_finish(result).get_content_type?.() || type;
                }
                catch (e) { }
            });
        }
        catch (e) { }
    }
    return () => type;
}
function _openWithEntries(path, type) {
    try {
        if (!type || !Gio.AppInfo)
            return [];
        const seen = new Set();
        const apps = [];
        for (const app of [Gio.AppInfo.get_default_for_type(type, false), ...Gio.AppInfo.get_recommended_for_type(type)]) {
            const id = app?.get_id?.() || app?.get_name?.();
            if (!app || !id || seen.has(id) || app.should_show?.() === false)
                continue;
            seen.add(id);
            apps.push(app);
            if (apps.length >= 8)
                break;
        }
        return apps.map(app => ({
            label: _singleLine(app.get_name(), 72), icon: '',
            action: () => {
                app.launch([Gio.File.new_for_path(path)], global.create_app_launch_context());
                Main.overview.hide();
            }
        }));
    }
    catch (e) {
        return [];
    }
}
function _localContextItems(path, isDirectory, reveal) {
    const uri = Gio.File.new_for_path(path).get_uri();
    const parent = GLib.path_get_dirname?.(path) ?? path.replace(/\/[^/]*$/, '') ?? '/';
    const hide = (action) => () => { action(); Main.overview.hide(); };
    const items = [];
    if (reveal)
        items.push({ label: _('Show in folder'), icon: 'xsi-folder-open', action: hide(() => _fileManagerCall('ShowItems', uri, () => _launchUri(Gio.File.new_for_path(parent).get_uri()))) });
    return [
        ...items,
        { label: _('Open in terminal'), icon: 'xsi-utilities-terminal', action: hide(() => _openTerminalAt(isDirectory ? path : parent)) },
        null,
        { label: _('Copy path'), icon: 'xsi-edit-copy', action: () => _copyText(path) },
        // Without a file manager service the closest thing is the item's folder.
        { label: _('Properties'), icon: 'xsi-document-properties', action: hide(() => _fileManagerCall('ShowItemProperties', uri, () => {
                _launchUri(Gio.File.new_for_path(isDirectory ? path : parent).get_uri());
            })) }
    ];
}
var looksLikeExplicitUri = _looksLikeExplicitUri;
var getWebUri = _getWebUri;
var launchUri = _launchUri;
var copyText = _copyText;
var contentTypeReader = _contentTypeReader;
var openWithEntries = _openWithEntries;
var localContextItems = _localContextItems;
