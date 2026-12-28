/* Nemo Drop Shadow Control - Cinnamon extension
 *
 * Gives Nemo desktop icon labels a drop shadow and a color of their own. Nemo
 * has no GSettings key for either and GTK only reads extra styling from
 * $XDG_CONFIG_HOME/gtk-3.0/gtk.css, so the extension writes its rules to its own
 * stylesheet, ~/.config/gtk-3.0/nemo-drop-shadow.css, and keeps one @import line
 * for it, between markers, at the top of gtk.css. The rest of gtk.css is never
 * rewritten, and the import is put back if another program replaces the file.
 *
 * Nothing here blocks Cinnamon: files are read and written with the async Gio
 * APIs, and desktop liveness is asked over DBus instead of scanning processes.
 */

const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Settings = imports.ui.settings;
const Util = imports.misc.util;

const TAG = "Nemo Drop Shadow Control";

const DESKTOP_BUS_NAME = "org.NemoDesktop";
const DESKTOP_PROCESS = "nemo-desktop";

const GTK_DIR = GLib.build_filenamev([GLib.get_user_config_dir(), "gtk-3.0"]);
const GTK_CSS = GLib.build_filenamev([GTK_DIR, "gtk.css"]);
const OVERLAY_CSS = GLib.build_filenamev([GTK_DIR, "nemo-drop-shadow.css"]);
const OVERLAY_IMPORT = "@import url(\"" + GLib.filename_to_uri(OVERLAY_CSS, null) + "\");";

/* The label style class is repeated on purpose: it outranks a plain
 * .nemo-desktop.nemo-canvas-item rule, so a leftover text-shadow in the user's
 * own gtk.css cannot silently win. */
const LABEL = ".nemo-desktop.nemo-canvas-item.nemo-canvas-item";

const DEFAULT_TEXT_COLOR = "#ffffff";
const DEFAULT_SHADOW_COLOR = "#000000";

/* Setting key to bound property. */
const BINDINGS = {
    "enabled": "enabled",
    "horizontal-distance": "horizontalDistance",
    "vertical-distance": "verticalDistance",
    "radius": "radius",
    "text-color": "textColor",
    "shadow-color": "shadowColor"
};

const APPLY_DELAY = 700;    /* ms after the last setting change */
const FILE_DELAY = 400;     /* ms after gtk.css changed */
const POLL_INTERVAL = 200;  /* ms between desktop checks */
const RESPAWN_WAIT = 700;   /* ms to let cinnamon-session restart the desktop */
const GIVE_UP = 3500;       /* ms before leaving the desktop alone */

/* GTK's color chooser stores "rgb(r,g,b)" / "rgba(r,g,b,a)"; older settings
 * files may hold a hex value. The value ends up in a stylesheet, so anything
 * else is replaced with the default. */
const CSS_COLOR_RE = /^(#[0-9a-fA-F]{3,8}|rgba?\(\s*\d{1,3}(\.\d+)?\s*,\s*\d{1,3}(\.\d+)?\s*,\s*\d{1,3}(\.\d+)?(\s*,\s*(0|1|0?\.\d+))?\s*\)|[a-zA-Z]{3,20})$/;

const MARK_BEGIN = "/* Nemo Drop Shadow Control: begin */";
const MARK_END = "/* Nemo Drop Shadow Control: end */";

/* Our managed block (possibly repeated by an older run) ... */
const MANAGED_BLOCK_RE = /\/\* Nemo Drop Shadow Control: begin \*\/[\s\S]*?\/\* Nemo Drop Shadow Control: end \*\/\n?/g;
/* ... a bare import of our stylesheet, if the markers were dropped ... */
const OUR_IMPORT_RE = /^[ \t]*@import[^\n]*nemo-drop-shadow\.css[^\n]*\n?/gm;
/* ... and the block the original Python program wrote. */
const LEGACY_BLOCK_RE = /[ \t]*\/\* Custom drop shadow settings for Nemo \*\/[\s\S]*?\/\* End of custom drop shadow settings for Nemo \*\/\n?/g;

const decoder = new TextDecoder("utf-8");
const encoder = new TextEncoder();

let nemoDesktopSettings = null;

function reportError(error) {
    if (typeof logError === "function")
        logError(error, TAG);
}

/* Writes and deletes act on the target of a symlink, so a dotfiles-managed
 * gtk.css is not replaced by a regular file. */
function resolveLink(path) {
    try {
        const target = GLib.file_read_link(path);
        if (target)
            return target.charAt(0) === "/" ? target : GLib.build_filenamev([GLib.path_get_dirname(path), target]);
    } catch (e) {}
    return path;
}

function readText(path) {
    return new Promise((resolve, reject) => Gio.File.new_for_path(path)
        .load_contents_async(null, (file, result) => {
            try {
                resolve(decoder.decode(file.load_contents_finish(result)[1]));
            } catch (e) {
                reject(e);
            }
        })).catch(() => null);
}

function writeText(path, text) {
    return new Promise(resolve => Gio.File.new_for_path(resolveLink(path))
        .replace_contents_bytes_async(new GLib.Bytes(encoder.encode(text)), null, false,
            Gio.FileCreateFlags.REPLACE_DESTINATION, null, (file, result) => {
                try {
                    file.replace_contents_finish(result);
                    resolve(true);
                } catch (e) {
                    reportError(e);
                    resolve(false);
                }
            }));
}

function deleteFile(path) {
    return new Promise(resolve => Gio.File.new_for_path(resolveLink(path))
        .delete_async(GLib.PRIORITY_DEFAULT, null, (file, result) => {
            try {
                file.delete_finish(result);
                resolve(true);
            } catch (e) {
                resolve(false);
            }
        }));
}

/* Is a desktop running? nemo-desktop owns org.NemoDesktop while it manages the
 * desktop, which is cheaper and safer to ask than to scan processes. */
function queryDesktopRunning(callback) {
    try {
        Gio.DBus.session.call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
            "NameHasOwner", new GLib.Variant("(s)", [DESKTOP_BUS_NAME]), null, Gio.DBusCallFlags.NONE, -1, null,
            (connection, result) => {
                let running = false;
                try {
                    running = connection.call_finish(result).deep_unpack()[0];
                } catch (e) {}
                callback(running);
            });
    } catch (e) {
        callback(false);
    }
}

/* Whether the user wants desktop icons at all. nemo-desktop is a session app
 * with X-GNOME-AutoRestart; if this is false, the session leaves it stopped and
 * the extension must not bring it back. */
function desktopIconsEnabled() {
    try {
        if (nemoDesktopSettings === null)
            nemoDesktopSettings = new Gio.Settings({ schema_id: "org.nemo.desktop" });
        return nemoDesktopSettings.get_boolean("show-desktop-icons");
    } catch (e) {
        return true;
    }
}

function cssColor(value, fallback) {
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (CSS_COLOR_RE.test(trimmed))
            return trimmed;
    }
    return fallback;
}

function clampInteger(value, min, max, fallback) {
    const number = Number(value);
    return Math.max(min, Math.min(max, Math.round(isFinite(number) ? number : fallback)));
}

function stripManaged(text) {
    return text.replace(MANAGED_BLOCK_RE, "")
               .replace(OUR_IMPORT_RE, "")
               .replace(LEGACY_BLOCK_RE, "");
}

class NemoDropShadowControl {
    constructor(metadata) {
        this.metadata = metadata;

        this._settings = null;
        this._monitors = [];
        this._applyTimer = 0;
        this._applying = false;
        this._applyAgain = false;
        this._reloadTimer = 0;
        this._reloading = false;
        this._reloadAgain = false;
        this._quitSent = false;
        this._active = false;

        /* Overwritten by the settings bindings; these are the schema defaults. */
        this.enabled = true;
        this.horizontalDistance = 1;
        this.verticalDistance = 1;
        this.radius = 3;
        this.textColor = DEFAULT_TEXT_COLOR;
        this.shadowColor = DEFAULT_SHADOW_COLOR;
    }

    enable() {
        if (this._active)
            return;
        this._active = true;

        this._settings = new Settings.ExtensionSettings(this, this.metadata.uuid);
        for (const key in BINDINGS)
            this._settings.bind(key, BINDINGS[key], () => this._queueApply(APPLY_DELAY), null);

        try {
            GLib.mkdir_with_parents(GTK_DIR, 0o755);
        } catch (e) {
            reportError(e);
        }

        this._watch();
        this._apply();
    }

    disable() {
        if (!this._active)
            return;
        this._active = false;

        this._clearApplyTimer();
        this._clearReloadTimer();
        this._reloading = false;
        this._reloadAgain = false;
        this._unwatch();

        if (this._settings) {
            try {
                this._settings.finalize();
            } catch (e) {
                reportError(e);
            }
            this._settings = null;
        }

        this._remove();
    }

    /* Removing the stylesheet and its import is the last thing that happens, so
     * it must run to the end even though the extension is already unloading. */
    async _remove() {
        let changed = await this._setImport(false);
        changed = await deleteFile(OVERLAY_CSS) || changed;
        if (changed)
            this._reloadDesktop();
    }

    /* Coalesce a slider drag or a burst of file events into one write and one
     * desktop reload. */
    _queueApply(delay) {
        if (!this._active || this._applyTimer)
            return;
        this._applyTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._applyTimer = 0;
            this._apply();
            return GLib.SOURCE_REMOVE;
        });
    }

    async _apply() {
        if (!this._active)
            return;
        if (this._applying) {
            this._applyAgain = true;
            return;
        }

        this._applying = true;
        let changed = false;
        try {
            changed = await this._writeOverlay(this._buildCss());
            if (this._active)
                changed = await this._setImport(true) || changed;
        } catch (e) {
            reportError(e);
        }
        this._applying = false;

        if (changed && this._active)
            this._reloadDesktop();

        if (this._applyAgain) {
            this._applyAgain = false;
            this._apply();
        }
    }

    _buildCss() {
        const textColor = cssColor(this.textColor, DEFAULT_TEXT_COLOR);

        /* The label color is a setting of its own: switching the shadow off
         * hands hover and selection back to Nemo, but the chosen text color
         * keeps applying, so the color button stays usable with no shadow. */
        if (!this.enabled) {
            return "/* Nemo Drop Shadow Control is switched off: Nemo's own shadow and hover/\n" +
                   " * selection styling apply, and only the label color is set. */\n" +
                   LABEL + " {\n    color: " + textColor + ";\n}\n";
        }

        const x = clampInteger(this.horizontalDistance, -5, 5, 1);
        const y = clampInteger(this.verticalDistance, -5, 5, 1);
        const blur = clampInteger(this.radius, 0, 10, 3);
        /* Stacked twice, as the Python program did, so the label edge stays dense. */
        const shadow = x + "px " + y + "px " + blur + "px " + cssColor(this.shadowColor, DEFAULT_SHADOW_COLOR);

        return "/* Generated by the Nemo Drop Shadow Control extension. The file is rewritten from\n" +
               " * the extension's settings, so do not edit it. */\n\n" +
               LABEL + " {\n" +
               "    color: " + textColor + ";\n" +
               "    text-shadow: " + shadow + ", " + shadow + ";\n" +
               "}\n" +
               LABEL + ":hover {\n" +
               "    background-color: alpha(@theme_selected_bg_color, 0.33);\n" +
               "    background-image: none;\n" +
               "}\n" +
               LABEL + ":selected {\n" +
               "    background-color: @theme_selected_bg_color;\n" +
               "    background-image: none;\n" +
               "    color: @theme_selected_fg_color;\n" +
               "    text-shadow: none;\n" +
               "}\n";
    }

    async _writeOverlay(css) {
        if (await readText(OVERLAY_CSS) === css)
            return false;
        return writeText(OVERLAY_CSS, css);
    }

    /* Adds (or removes) the single @import for our stylesheet at the top of
     * gtk.css. Returns true when gtk.css had to be changed. */
    async _setImport(insert) {
        const text = await readText(GTK_CSS);
        if (text === null && !insert)
            return false;

        const stripped = stripManaged(text || "");
        const wanted = insert
            ? MARK_BEGIN + "\n" + OVERLAY_IMPORT + "\n" + MARK_END + "\n" + stripped
            : stripped;

        if (wanted === text)
            return false;
        return writeText(GTK_CSS, wanted);
    }

    _watch() {
        this._unwatch();
        try {
            this._monitors = [
                Gio.File.new_for_path(GTK_CSS).monitor_file(Gio.FileMonitorFlags.NONE, null),
                Gio.File.new_for_path(GTK_DIR).monitor_directory(Gio.FileMonitorFlags.NONE, null)
            ];
        } catch (e) {
            reportError(e);
        }
        for (const monitor of this._monitors)
            monitor.connect("changed", () => this._queueApply(FILE_DELAY));
    }

    _unwatch() {
        for (const monitor of this._monitors) {
            try {
                monitor.cancel();
            } catch (e) {}
        }
        this._monitors = [];
    }

    _spawn(argv) {
        try {
            Util.spawn(argv);
        } catch (e) {
            reportError(e);
        }
    }

    /* nemo-desktop reads gtk.css once at startup and GTK has no live CSS reload,
     * so a new shadow only shows up when the desktop process restarts. It is a
     * cinnamon-session app with X-GNOME-AutoRestart, so the session starts a
     * fresh one as soon as the old one quits. This asks it to quit, waits for
     * that respawn, and starts one itself only if nothing came back and the user
     * still wants desktop icons. */
    _reloadDesktop() {
        if (this._reloading) {
            this._reloadAgain = true;
            return;
        }
        this._reloading = true;
        this._reloadAgain = false;
        this._quitSent = false;
        this._pollDesktop(0);
    }

    _pollDesktop(waited) {
        queryDesktopRunning(running => {
            if (!this._reloading)
                return;

            if (!running) {
                if (waited < RESPAWN_WAIT) {
                    this._pollLater(waited);
                } else {
                    this._finishReload(true);
                }
                return;
            }

            if (waited >= GIVE_UP) {
                this._finishReload(false);
                return;
            }

            if (!this._quitSent) {
                this._quitSent = true;
                this._spawn([DESKTOP_PROCESS, "--quit"]);
            }

            this._pollLater(waited);
        });
    }

    _pollLater(waited) {
        this._reloadTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_INTERVAL, () => {
            this._reloadTimer = 0;
            this._pollDesktop(waited + POLL_INTERVAL);
            return GLib.SOURCE_REMOVE;
        });
    }

    _finishReload(gone) {
        this._reloading = false;
        this._quitSent = false;

        if (gone && desktopIconsEnabled())
            this._spawn([DESKTOP_PROCESS]);

        if (this._reloadAgain) {
            this._reloadAgain = false;
            this._reloadDesktop();
        }
    }

    _clearApplyTimer() {
        if (this._applyTimer) {
            GLib.source_remove(this._applyTimer);
            this._applyTimer = 0;
        }
    }

    _clearReloadTimer() {
        if (this._reloadTimer) {
            GLib.source_remove(this._reloadTimer);
            this._reloadTimer = 0;
        }
    }
}

/* Cinnamon loads extensions as plain modules: init(), enable() and disable()
 * have to exist at module level. */
var _instance = null;   /* var: reachable from Looking Glass and the test harness. */

function init(metadata) {
    _instance = new NemoDropShadowControl(metadata);
}

function enable() {
    if (_instance !== null)
        _instance.enable();
}

function disable() {
    if (_instance !== null)
        _instance.disable();
}
