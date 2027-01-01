// Rounded Corners: Round window corners of the Cinnamon Desktop

// Copyright (c) 2026 Kevin Langman

// Rounded Corners effect (borrowed from Blur-my-shell / Aurélien Hamy) modified for Cinnamon by Kevin Langman 2025

// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.

// You should have received a copy of the GNU General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

const Clutter        = imports.gi.Clutter;
const St             = imports.gi.St;
const Settings       = imports.ui.settings;
const SignalManager  = imports.misc.signalManager;
const Signals        = imports.signals;
const Main           = imports.ui.main;
const Meta           = imports.gi.Meta;
const MessageTray    = imports.ui.messageTray;
const Util           = imports.misc.util;
const Cinnamon       = imports.gi.Cinnamon;
const GLib           = imports.gi.GLib;
const GObject        = imports.gi.GObject;
const Gio            = imports.gi.Gio;
const Gettext        = imports.gettext;

const UUID = "RoundedCorners@klangman";

// Translation support: look in the extension's own catalog first, then fall back to Cinnamon's
Gettext.bindtextdomain(UUID, GLib.get_user_data_dir() + "/locale");

function _(text) {
   let locText = Gettext.dgettext(UUID, text);
   if (locText === text)
      locText = window._(text);
   return locText;
}

// User visible messages for each list the window picker can add to. Each one is a complete
// sentence so translators don't have to fit a list name into a sentence. "%s" is the application.
function getListMessages(listKey) {
   switch (listKey) {
      case "windows-inclusion-list":
         return { hint:    _("Click a window to add its application to the inclusion list.  Esc or right-click to cancel."),
                  already: _("\"%s\" is already in the inclusion list."),
                  enabled: _("Enabled \"%s\" in the inclusion list."),
                  added:   _("Added \"%s\" to the inclusion list.") };
      case "windows-exclusion-list":
         return { hint:    _("Click a window to add its application to the exclusion list.  Esc or right-click to cancel."),
                  already: _("\"%s\" is already in the exclusion list."),
                  enabled: _("Enabled \"%s\" in the exclusion list."),
                  added:   _("Added \"%s\" to the exclusion list.") };
      default: // "border-app-list"
         return { hint:    _("Click a window to add its application to the application border list.  Esc or right-click to cancel."),
                  already: _("\"%s\" is already in the application border list."),
                  enabled: _("Enabled \"%s\" in the application border list."),
                  added:   _("Added \"%s\" to the application border list.") };
   }
}

// Cinnamon 6.7.6+ loads xlet modules with the native importer and deprecates require() (it logs a
// warning and evaluates the module twice). Older versions only have require().
const Extension = imports.ui.extension;
const Me = (typeof Extension.getCurrentExtension === "function") ? Extension.getCurrentExtension() : null;
const CornerEffect = (Me && Me.imports) ? Me.imports.corner : require("./corner");

const CORNER_EFFECT_NAME = "corner";
const PADDING_EFFECT_NAME = "corner-shadow-padding";
const SHADOW_EFFECT_NAME = "corner-shadow";

let roundedCorners;

function debugMsg(...params) {
   //log(...params);
}

// Shared notifier between this extension and other extensions (e.g. Blur Cinnamon), published as
// global.roundedCornersNotifier. Whichever extension loads first creates it, and neither ever removes
// it, so either can connect to it at any time, whatever the load order. Each extension disconnects only
// its own handlers. This extension emits:
//   "enabled"                     it started; metaWindow._roundedCornersRadius is now set on every window it rounds
//   "radius-changed" (metaWindow) that window's _roundedCornersRadius ([top, bottom] in logical pixels,
//                                 null for corners this extension isn't rounding, which should be treated as
//                                 for a window it doesn't round) was set, changed or cleared (undefined)
//   "disabled"                    it stopped; no window has _roundedCornersRadius any more
// and keeps notifier.enabled true while it's running.
function getRoundedCornersNotifier() {
   let notifier = global.roundedCornersNotifier;
   if (!notifier || typeof notifier.connect !== "function" || typeof notifier.emit !== "function") {
      notifier = { enabled: false };
      Signals.addSignalMethods(notifier);
      global.roundedCornersNotifier = notifier;
   }
   return notifier;
}

// All of a window's surface actors. On X11 there is one. On Wayland a window can also have
// subsurfaces (e.g. Firefox draws its page content into one), and Muffin puts each one's actor
// directly in the window actor, as a sibling of the main surface's actor rather than its child.
// Don't assume they come first: other extensions (e.g. Blur Cinnamon) may insert their own
// actors before them.
function getSurfaceActors(compositor) {
   if (!compositor)
      return [];
   return compositor.get_children().filter(child =>
      (Meta.SurfaceActor && child instanceof Meta.SurfaceActor) ||
      child.constructor.name.includes("SurfaceActor"));
}

// Find the window's main surface actor (the one covering the buffer rect): the largest one.
// Subsurfaces lie inside it, and unused ones are 0x0. On a tie the first (lowest) one wins.
function getSurfaceActor(compositor) {
   let main = null, mainArea = -1;
   for (let surface of getSurfaceActors(compositor)) {
      let area = surface.width * surface.height;
      if (area > mainArea) {
         main = surface;
         mainArea = area;
      }
   }
   return main;
}

// Some apps draw part of their own shadow/border inside the frame rect they report.
// Pull the clip in by this many pixels on each side for those apps (keyed by WM_CLASS).
// TODO: move this into the windows-inclusion-list settings as inset columns.
// Entry syntax:  "<WM_CLASS>": { left: <px>, top: <px>, right: <px>, bottom: <px> },
const CLIP_INSETS = {
};
const NO_INSET = { left: 0, top: 0, right: 0, bottom: 0 };

// Windows draw their 1px outer border line just outside the frame rect Muffin reports:
// Muffin themes for Muffin-decorated windows, and Gtk/Firefox client-side decorations
// (as part of their shadow). Grow the clip by this much on every side to keep that line.
// Per-app CLIP_INSETS are applied on top of this.
const BORDER_OUTSET = 1;

// A new window's actor exists (with its full size) before the app has drawn anything into it.
// Until then the surface is empty, but the border and shadow would still be drawn around it,
// a visible empty frame for as long as the app takes to draw (a second or more for slow
// starters like Resources). So new windows are rounded only once Muffin says the first frame
// is on screen. If that never comes, round them anyway after this long. It only matters if the
// first-frame signal is missed, and a window left square for good would be worse than a late border.
const FIRST_FRAME_TIMEOUT_MS = 10000;
const HAS_FIRST_FRAME_SIGNAL = (() => {
   try {
      return GObject.signal_lookup("first-frame", Meta.WindowActor) !== 0;
   } catch (e) {
      return false;
   }
})();

// Convert a colour value ("rgb(r,g,b)", "rgba(r,g,b,a)", "#rrggbb" or "#rrggbbaa") to [r, g, b, a], each 0..1.
// Returns null if the value can't be parsed.
function tryParseColor(value) {
   value = (value || "").trim();
   let m = /rgba?\(([^)]*)\)/.exec(value || "");
   if (m) {
      let p = m[1].split(",").map(v => parseFloat(v));
      if (p.length >= 3 && p.every(v => !isNaN(v)))
         return [p[0] / 255, p[1] / 255, p[2] / 255, p.length > 3 ? p[3] : 1];
   }
   m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(value);
   if (m) {
      let n = parseInt(m[1], 16);
      let a = m[2] ? parseInt(m[2], 16) / 255 : 1;
      return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, a];
   }
   return null;
}

function parseColor(value) {
   return tryParseColor(value) || [0, 0, 0, 0.3];
}

// Read a text file asynchronously. Resolves to its text, or null if it can't be read or the read is cancelled.
function loadTextFile(path, cancellable) {
   return new Promise(resolve => {
      Gio.File.new_for_path(path).load_contents_async(cancellable, (file, result) => {
         try {
            let [ok, bytes] = file.load_contents_finish(result);
            if (!ok)
               resolve(null);
            else   // TextDecoder is missing from older cjs releases
               resolve(typeof TextDecoder !== "undefined" ? new TextDecoder().decode(bytes) : imports.byteArray.toString(bytes));
         } catch (e) {
            resolve(null);
         }
      });
   });
}

// Collect the @define-color names of a GTK CSS file (and the files it @imports) into defines.
// Later definitions replace earlier ones, as in GTK. Resolves to false if the file can't be read.
async function collectColorDefines(path, defines, cancellable, depth = 0) {
   let text = depth < 8 ? await loadTextFile(path, cancellable) : null;
   if (!text)
      return false;
   text = text.replace(/\/\*[\s\S]*?\*\//g, "");
   let dir = GLib.path_get_dirname(path);
   // Walk the @import and @define-color rules in file order
   let rule = /@import\s+(?:url\(\s*)?["']?([^"')\s;]+)["']?\s*\)?\s*;|@define-color\s+([\w-]+)\s+([^;]+);/g;
   let m;
   while ((m = rule.exec(text)) !== null) {
      if (m[1]) {
         if (!m[1].includes(":"))   // relative or absolute paths only, not resource: or other URIs
            await collectColorDefines(GLib.path_is_absolute(m[1]) ? m[1] : GLib.build_filenamev([dir, m[1]]), defines, cancellable, depth + 1);
      } else {
         defines[m[2]] = m[3].trim();
      }
   }
   return true;
}

// Resolve a @define-color name to [r, g, b, a], following "@other" references.
// Colour expressions (shade(), mix(), alpha()...) aren't evaluated and give null.
function resolveColorDefine(name, defines, depth = 0) {
   let value = defines[name];
   if (!value || depth > 8)
      return null;
   if (value.startsWith("@"))
      return resolveColorDefine(value.substring(1), defines, depth + 1);
   return tryParseColor(value);
}

// Resolves to the GTK theme's accent colour as [r, g, b, a], or null if the theme doesn't define one.
// Most GTK3 themes (Mint-Y included) define theme_selected_bg_color, and it follows the theme's
// colour variant. The theme's CSS is read directly rather than through a Gtk.StyleContext: under
// Wayland Cinnamon's process has no GDK display (and GTK aborts if a style context is created
// without one), and when it does have one its theme isn't necessarily the user's GTK theme.
async function lookupThemeAccentColor(themeName, cancellable) {
   if (!themeName)
      return null;
   let dirs = [GLib.build_filenamev([GLib.get_home_dir(), ".themes"]),
               GLib.build_filenamev([GLib.get_user_data_dir(), "themes"])];
   for (let dir of GLib.get_system_data_dirs())
      dirs.push(GLib.build_filenamev([dir, "themes"]));
   // The first folder that has the theme is the one GTK uses
   for (let dir of dirs) {
      let defines = {};
      if (await collectColorDefines(GLib.build_filenamev([dir, themeName, "gtk-3.0", "gtk.css"]), defines, cancellable))
         return resolveColorDefine("theme_selected_bg_color", defines);
      if (cancellable.is_cancelled())
         return null;
   }
   return null;
}

// The shadow-color-mode setting's values, as shadow.glsl's shadow_color_mode
const SHADOW_COLOR_MODES = { black: 0, color: 1, gradient: 2, rainbow: 3 };

// The fire effect's strength (0..1) at t (0..1 through its duration): it flares up quickly,
// burns at full strength for a while, then dies down
const FIRE_DIE_DOWN_START = 0.38;   // the die-down takes the last 62% of the duration
const FIRE_FLARE_UP = 0.08;         // the flare-up takes the first 8%
function fireAmount(t) {
   if (t < FIRE_FLARE_UP)
      return t / FIRE_FLARE_UP;
   if (t < FIRE_DIE_DOWN_START)
      return 1;
   return fireDieDown((t - FIRE_DIE_DOWN_START) / (1 - FIRE_DIE_DOWN_START));
}

// How much of the fire is left at x (0..1 through the die-down)
function fireDieDown(x) {
   x = Math.min(1, Math.max(0, x));
   return 1 - x * x * (3 - 2 * x);
}

// A window focused for the first time before it was rounded (e.g. still waiting for its first
// frame) still gets its fire when it is rounded, if that happens within this long
const FIRE_PENDING_MS = 15000;
// Stop waiting for a burning window to appear on screen after this long
const FIRE_WAIT_MS = 10000;

// A Clutter.Timeline that emits "new-frame" on every frame until stopped. Newer Clutter drives
// timelines from an actor's frame clock; older Clutter has no "actor" property and uses the master clock.
function newFrameTimeline(onFrame) {
   let props = { duration: 1000, repeat_count: -1 };
   let timeline;
   try {
      timeline = new Clutter.Timeline(Object.assign({ actor: global.stage }, props));
   } catch (e) {
      timeline = new Clutter.Timeline(props);
   }
   timeline.connect("new-frame", onFrame);
   timeline.start();
   return timeline;
}

// Muffin's per-window shadow mode (MetaShadowMode: AUTO=0, FORCED_OFF=1, FORCED_ON=2)
const SHADOW_MODE_FORCED_OFF = Meta.ShadowMode ? Meta.ShadowMode.FORCED_OFF : 1;

// The window types that get a frame and can be rounded (and picked in the window picker).
// Everything else (docks, the desktop, menus, tooltips, notifications, splash screens...) is left alone.
const ROUNDED_TYPES = [Meta.WindowType.NORMAL, Meta.WindowType.DIALOG,
                       Meta.WindowType.MODAL_DIALOG, Meta.WindowType.UTILITY];

// ---------------------------------------------------------------------------------------------
// Theme corner override (the "Theme Corners" settings page)
//
// Most GTK themes round the top corners of windows themselves, and the corner effect can only take pixels away, so a
// radius smaller than the theme's leaves a gap. With the option enabled (and its "I understand" box ticked) a generated
// stylesheet that squares off GTK window corners is pulled in by an @import line at the top of the user's gtk.css, for
// GTK3 and GTK4. The generated files sit in the gtk-3.0/gtk-4.0 folders themselves so that Flatpak applications that
// are allowed to read those folders can also read the imported file. GTK only reads gtk.css when a process starts, so
// open applications (and Cinnamon, for the server side decorations Muffin draws) only change when restarted.

const THEME_CSS_MARKER = "/* Added by Rounded Corners */";
const THEME_CSS_FILE = "rounded-corners.css";

const THEME_CSS = {
   "gtk-3.0": `/* Only the corner radius is changed. The theme's borders and shadows are kept: the corner effect clips the
 * client side shadow away on rounded windows anyway, and the 1px outline the theme draws with the decoration's
 * box-shadow is what the "Match" border mode carries around the rounded corners. */

/* Square off the title bars of GTK3 applications */
headerbar, .titlebar {
   border-radius: 0px;
   border-top-left-radius: 0px;
   border-top-right-radius: 0px;
}

/* Window decorations only. Popups (combobox/menu dropdowns) and tooltips keep the theme's rounding */
window.csd:not(.popup):not(tooltip),
window.csd:not(.popup):not(tooltip) > decoration,
window.solid-csd > decoration,
window.ssd > decoration,
window.ssd > decoration:backdrop {
   border-radius: 0px;
   border-top-left-radius: 0px;
   border-top-right-radius: 0px;
}
`,
   "gtk-4.0": `/* Square off the windows of GTK4 (and libadwaita) applications */
window {
   --window-radius: 0px;
   border-radius: 0px;
}
`
};

// True when path, once symlinks are resolved, is inside a theme's folder (~/.themes, ~/.local/share/themes,
// /usr/share/themes, ...). Some theme installers link ~/.config/gtk-4.0/gtk.css to the theme's own stylesheet, and
// writing through that link would change the theme itself.
function isThemeFile(file, depth = 0) {
   if (depth > 10)
      return false;
   try {
      let info = file.query_info("standard::is-symlink,standard::symlink-target", Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
      if (!info.get_is_symlink())
         return false;
      let target = Gio.File.new_for_path(GLib.canonicalize_filename(info.get_symlink_target(), file.get_parent().get_path()));
      // The target may itself be a link
      return /\/\.?themes\//.test(target.get_path()) || isThemeFile(target, depth + 1);
   } catch (e) {
      return false;
   }
}

function isSymlink(file) {
   try {
      return file.query_info("standard::is-symlink", Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null).get_is_symlink();
   } catch (e) {
      return false;
   }
}

// Add or remove the @import of the generated stylesheet in one gtk.css (gtkDir is "gtk-3.0" or "gtk-4.0")
function syncThemeCssFile(gtkDir, add) {
   let configDir = GLib.build_filenamev([GLib.get_user_config_dir(), gtkDir]);
   let gtkCssFile = Gio.File.new_for_path(GLib.build_filenamev([configDir, "gtk.css"]));
   let cssFile = Gio.File.new_for_path(GLib.build_filenamev([configDir, THEME_CSS_FILE]));

   if (gtkCssFile.query_exists(null) && isThemeFile(gtkCssFile)) {
      if (add)
         global.logWarning(`${UUID}: ${gtkCssFile.get_path()} is a link into a theme's files, leaving it unchanged`);
      add = false;
   }

   let existed = gtkCssFile.query_exists(null);
   let contents = "";
   if (existed) {
      let [ok, bytes] = gtkCssFile.load_contents(null);
      contents = new TextDecoder().decode(bytes);
   }
   let kept = contents.split("\n").filter( (line) => !line.includes(THEME_CSS_MARKER) );
   let newContents;
   if (add) {
      GLib.mkdir_with_parents(configDir, 0o755);
      GLib.file_set_contents(cssFile.get_path(), `/* Generated by Rounded Corners (${UUID}). Do not edit, it is removed when the "Theme Corners" option is turned off. */\n\n` + THEME_CSS[gtkDir]);
      // At the top: CSS ignores an @import that comes after other rules. Rules the user adds below still win.
      let importLine = `@import url("${cssFile.get_uri()}"); ${THEME_CSS_MARKER}`;
      newContents = (contents === "") ? importLine + "\n" : [importLine, ...kept].join("\n");
   } else {
      newContents = kept.join("\n");
   }
   if (newContents !== contents) {
      if (!add && newContents.trim() === "" && !isSymlink(gtkCssFile)) {
         // Only our import was in there, so the file was most likely created by us
         gtkCssFile.delete(null);
      } else {
         GLib.mkdir_with_parents(configDir, 0o755);
         // replace_contents() follows a symlinked gtk.css (i.e. dotfile managers) rather than replacing the link
         gtkCssFile.replace_contents(new TextEncoder().encode(newContents), null, false, Gio.FileCreateFlags.NONE, null);
      }
   }
   if (!add && cssFile.query_exists(null))
      cssFile.delete(null);
}

// Make the user's gtk.css files import (or not import) the generated stylesheets.
// enabled: the option is on and the "I understand" box is ticked.
function syncThemeCss(enabled) {
   for (let gtkDir of Object.keys(THEME_CSS)) {
      try {
         syncThemeCssFile(gtkDir, enabled);
      } catch (e) {
         global.logError(`${UUID}: Unable to update ${gtkDir}/gtk.css: ${e}`);
      }
   }
}

class RoundedCorners {
   constructor(metadata) {
      this.metaData = metadata;
   }

   enable() {
      this.settings = new Settings.ExtensionSettings(this, this.metaData.uuid);
      // Save the version number to the settings so that the About page can read it
      this.settings.setValue("ext-version", this.metaData.version);
      // Any change to a setting re-evaluates every window
      let refresh = () => this._refreshAllWindows();
      this.settings.bind("auto-include",             "autoInclude",      refresh);
      this.settings.bind("corner-radius",            "cornerRadius",     refresh);
      this.settings.bind("corners-top",              "cornersTop",       refresh);
      this.settings.bind("corners-bottom",           "cornersBottom",    refresh);
      this.settings.bind("disable-maximized",        "disableMaximized", refresh);
      this.settings.bind("disable-tiled",            "disableTiled",     refresh);
      this.settings.bind("windows-inclusion-list",   "inclusionList",    refresh);
      this.settings.bind("windows-exclusion-list",   "exclusionList",    refresh);
      this.settings.bind("border-mode",              "borderMode",       refresh);
      this.settings.bind("border-width",             "borderWidth",      refresh);
      this.settings.bind("border-contrast",          "borderContrast",   refresh);
      this.settings.bind("border-color",             "borderColor",      refresh);
      this.settings.bind("border-color-unfocused",   "borderColorUnfocused", refresh);
      this.settings.bind("border-theme-accent",      "borderThemeAccent", refresh);
      this.settings.bind("border-accent-unfocused-opacity", "borderAccentUnfocusedOpacity", refresh);
      this.settings.bind("border-app-list",          "borderAppList",    refresh);
      this.settings.bind("shadow-enabled",           "shadowEnabled",    refresh);
      this.settings.bind("shadow-size",              "shadowSize",       refresh);
      this.settings.bind("shadow-offset",            "shadowOffset",     refresh);
      this.settings.bind("shadow-opacity",           "shadowOpacity",    refresh);
      this.settings.bind("shadow-unfocused-opacity", "shadowUnfocusedOpacity", refresh);
      this.settings.bind("shadow-color-mode",        "shadowColorMode",  refresh);
      this.settings.bind("shadow-color",             "shadowColor",      refresh);
      this.settings.bind("shadow-color-2",           "shadowColor2",     refresh);
      this.settings.bind("shadow-gradient-angle",    "shadowGradientAngle", refresh);
      this.settings.bind("shadow-glow",              "shadowGlow",       refresh);
      this.settings.bind("shadow-color-all-windows", "shadowColorAllWindows", refresh);
      this.settings.bind("shadow-rainbow-turn-time", "shadowRainbowTurnTime", () => this._updateRainbowAnimation());
      // Read when a fire starts (or on each of its frames), so no refresh is needed
      this.settings.bind("shadow-fire-mode",         "shadowFireMode");
      this.settings.bind("shadow-fire-duration",     "shadowFireDuration");
      this.settings.bind("shadow-fire-height",       "shadowFireHeight");
      // Burning windows: compositor -> {start (s, null until on screen), created (s)}
      this._fires = new Map();
      this._fireTimeline = null;
      // Theme Corners page: the override only applies while its "I understand" box is ticked
      let themeCss = () => syncThemeCss(this._themeOverrideActive());
      this.settings.bind("theme-override-understood", "themeOverrideUnderstood", themeCss);
      this.settings.bind("theme-override-enabled",    "themeOverrideEnabled",    themeCss);
      themeCss();

      this._waitingWindows = new Set();
      this._signalManager = new SignalManager.SignalManager(null);
      this._signalManager.connect(global.display, "window-created", this._windowAdded, this);
      this._signalManager.connect(global.window_manager, "map", this._windowMapped, this);
      this._signalManager.connect(global.display, "notify::focus-window", this._onFocusChanged, this);

      // Follow GTK theme changes so the theme accent border colour can change with the theme
      // (the colour is read asynchronously; windows are redrawn when it arrives)
      this._themeChangeTimeoutId = 0;
      this._themeCancellable = null;
      this._themeAccentColor = null;
      this._interfaceSettings = new Gio.Settings({ schema_id: "org.cinnamon.desktop.interface" });
      this._signalManager.connect(this._interfaceSettings, "changed::gtk-theme", this._onGtkThemeChanged, this);
      this._updateThemeAccentColor();
      //this._signalManager.connect(global.display, "grab-op-begin", this._onWindowGrabbed, this);

      // Follow UI scale (and monitor layout) changes. The radius and the shadow's size and offset
      // are scaled, and the edge gaps kept in each window's data were measured at the old scale.
      this._scaleRefreshIds = [];
      this._signalManager.connect(St.ThemeContext.get_for_stage(global.stage), "notify::scale-factor", this._onScaleChanged, this);
      this._signalManager.connect(Main.layoutManager, "monitors-changed", this._onScaleChanged, this);

      // WindowTracker so we can map windows to application
      this._windowTracker = Cinnamon.WindowTracker.get_default();

      this.windowWithFocus = global.display.get_focus_window();
      this._fireLastFocus = this.windowWithFocus;
      // The fire only greets newly opened windows: count the ones already open as focused before
      for (let window of global.display.list_windows(0))
         window._roundedCornersFocusedOnce = true;

      // Notifier for other extensions (e.g. Blur Cinnamon), see getRoundedCornersNotifier()
      this._notifier = getRoundedCornersNotifier();
      this._notifier.enabled = true;

      // Round any existing windows that should be rounded
      this._refreshAllWindows();
      this._notify("enabled");

      // If this is the first time running Rounded Corners, send a welcome notification message
      if (this.settings.getValue("new-install")) {
         this.settings.setValue("new-install", 0);
         this._showWelcomeNotification();
      }
   }

   // The "Theme Corners" override is on and the user has ticked the "I understand" box
   _themeOverrideActive() {
      return !!(this.themeOverrideUnderstood && this.themeOverrideEnabled);
   }

   // Welcome the user and explain that nothing is rounded until the settings allow it
   _showWelcomeNotification() {
      let source = new MessageTray.Source(this.metaData.name);
      // The icon lives in the extension's root folder, metaData.path may point to the version subfolder
      let iconPath = GLib.build_filenamev([this.metaData.path, "icon.png"]);
      if (!GLib.file_test(iconPath, GLib.FileTest.EXISTS))
         iconPath = GLib.build_filenamev([GLib.path_get_dirname(this.metaData.path), "icon.png"]);
      let params = {};
      if (GLib.file_test(iconPath, GLib.FileTest.EXISTS))
         params.icon = new St.Icon({gicon: new Gio.FileIcon({file: Gio.File.new_for_path(iconPath)}), icon_size: source.ICON_SIZE});
      let notification = new MessageTray.Notification(source, _("Welcome to Rounded Corners"),
         _("Thanks for installing Rounded Corners!\n\nBy default no window corners will be rounded until you change the settings to allow it. Open the Rounded Corners settings to either round the corners of all windows by default, or add the applications you want rounded to the inclusion list. You can also adjust the corner radius, and add borders and shadows."),
         params);
      Main.messageTray.add(source);
      notification.addButton("rounded-corners-settings", _("Open Rounded Corners Settings"));
      notification.connect("action-invoked", (self, id) => {
         if (id === "rounded-corners-settings")
            Util.spawnCommandLineAsync("xlet-settings extension " + this.metaData.uuid);
      });
      notification.setUrgency(MessageTray.Urgency.CRITICAL);
      source.notify(notification);
   }

   // Remove the effect from every window, then re-apply it according to the current settings
   _refreshAllWindows() {
      let windows = global.display.list_windows(0);
      for (let i = 0; i < windows.length; i++) {
         let compositor = windows[i].get_compositor_private();
         if (compositor && compositor._roundedCornerData)
            this._unroundWindow(compositor);
         this._watchWindowState(windows[i]);
         this._roundWindow(windows[i]);
      }
      this._updateRainbowAnimation();
   }

   // The UI scale or the monitors changed. Windows are reconfigured for the new scale over the
   // next moments, and apps redraw at their own pace: while they do, a window's surface and buffer
   // rect can disagree, so _setClip() keeps the edge gaps it measured at the old scale, and nothing
   // fires once they agree again (until the window is next resized). Re-round every window once
   // soon (new radius and shadow size) and again once things have settled (fresh edge gaps).
   _onScaleChanged() {
      this._cancelScaleRefresh();
      for (let delay of [250, 1500]) {
         let id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._scaleRefreshIds = this._scaleRefreshIds.filter(other => other !== id);
            this._refreshAllWindows();
            return GLib.SOURCE_REMOVE;
         });
         this._scaleRefreshIds.push(id);
      }
   }

   _cancelScaleRefresh() {
      for (let id of this._scaleRefreshIds || [])
         GLib.source_remove(id);
      this._scaleRefreshIds = [];
   }

   // The GTK theme changed: re-read its accent colour.
   // The short delay lets a theme switcher that changes several settings in a row finish first.
   _onGtkThemeChanged() {
      if (this._themeChangeTimeoutId)
         GLib.source_remove(this._themeChangeTimeoutId);
      this._themeChangeTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
         this._themeChangeTimeoutId = 0;
         this._updateThemeAccentColor();
         return GLib.SOURCE_REMOVE;
      });
   }

   // Read the current GTK theme's accent colour, replacing any read still in progress,
   // and redraw the windows if the colour changed while it is in use
   _updateThemeAccentColor() {
      if (this._themeCancellable)
         this._themeCancellable.cancel();
      let cancellable = new Gio.Cancellable();
      this._themeCancellable = cancellable;
      lookupThemeAccentColor(this._interfaceSettings.get_string("gtk-theme"), cancellable).then(color => {
         if (cancellable.is_cancelled())
            return;
         this._themeCancellable = null;
         let changed = JSON.stringify(color) !== JSON.stringify(this._themeAccentColor);
         this._themeAccentColor = color;
         if (changed && this.borderThemeAccent !== "none")
            this._refreshAllWindows();
      }).catch(e => global.logError(`${UUID}: failed to read the GTK theme's accent colour: ${e}`));
   }

   _onFocusChanged() {
      let window = global.display.get_focus_window();
      this._fireFocusLost(window);
      if (window && window !== this.windowWithFocus) {
         if (this.windowWithFocus) {
            let compositor = this.windowWithFocus.get_compositor_private();
            if (compositor && compositor._roundedCornerData)
               this._setClip(this.windowWithFocus);
         }
         let compositor = window.get_compositor_private();
         if (compositor && compositor._roundedCornerData)
            this._setClip(window);
         this.windowWithFocus = window;
      }
      // windowWithFocus ignores moments with nothing focused (e.g. a click on the desktop);
      // the fire counts coming back from one as gaining focus
      if (window && window !== this._fireLastFocus) {
         let first = !window._roundedCornersFocusedOnce;
         window._roundedCornersFocusedOnce = true;
         // A window still burning (or dying down, which re-ignites) needs no new fire
         if (!this._reigniteFire(window) &&
             (this.shadowFireMode === "every" || (first && this.shadowFireMode === "new")))
            this._fireOnFocus(window);
      }
      this._fireLastFocus = window;
      this._updateRainbowAnimation();
   }

   // Fire effect
   //
   // When a window gets focus (every time, or only the first time for a newly opened window, as
   // the shadow-fire-mode setting says), flames burn around it for a few seconds over (or
   // instead of) its shadow, then die down to the normal shadow. The shadow actor is enlarged to make
   // room for the flames while the window burns. One timeline drives every burning window.

   _fireEnabled() {
      return !!(this.shadowEnabled && (this.shadowFireMode === "new" || this.shadowFireMode === "every"));
   }

   _fireOnFocus(metaWindow) {
      if (!this._fireEnabled())
         return;
      let compositor = metaWindow.get_compositor_private();
      if (compositor && compositor._roundedCornerData)
         this._startFire(metaWindow);
      else   // not rounded yet (e.g. waiting for its first frame): _roundWindow() starts it
         metaWindow._roundedCornersFirePending = GLib.get_monotonic_time() / 1000;
   }

   _startFire(metaWindow) {
      let compositor = metaWindow.get_compositor_private();
      if (!this._fireEnabled() || !compositor || !compositor._roundedCornerData || this._fires.has(compositor))
         return;
      this._fires.set(compositor, { start: null, created: GLib.get_monotonic_time() / 1000000 });
      this._setClip(metaWindow);   // make room for the flames
      if (!this._fireTimeline)
         this._fireTimeline = newFrameTimeline(() => this._onFireFrame());
   }

   // The flames' height in physical pixels (the setting is in logical pixels)
   _fireHeight() {
      let scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
      return Math.max(0, this.shadowFireHeight || 0) * scale;
   }

   _onFireFrame() {
      let now = GLib.get_monotonic_time() / 1000000;
      let duration = Math.max(0.5, this.shadowFireDuration || 2.5);
      for (let [compositor, fire] of this._fires) {
         let data = compositor._roundedCornerData;
         if (!data || !data.shadowEffect || !this._fireEnabled()) {
            // Unrounded or closed, or the fire was turned off
            this._fires.delete(compositor);
            if (data && data.shadowEffect) {
               data.shadowEffect.setFire(null);
               this._setClip(data.metaWindow);
            }
            continue;
         }
         // The fire starts once the window is actually on screen
         if (fire.start === null && !fire.dying) {
            if (!(compositor.visible && compositor.mapped)) {
               if (now - fire.created > FIRE_WAIT_MS / 1000) {
                  this._fires.delete(compositor);
                  this._setClip(data.metaWindow);
               }
               continue;
            }
            fire.start = now;
            fire.flameStart = now;   // the flames' motion; unlike start, never moved by a re-ignite
         }
         let amount, done;
         if (fire.dying) {
            // Lost focus while burning: a normal-length die-down from the strength it had then
            let x = (now - fire.dying.start) / (duration * (1 - FIRE_DIE_DOWN_START));
            done = x >= 1 || !(fire.dying.amount > 0);
            amount = fire.dying.amount * fireDieDown(x);
         } else {
            let t = (now - fire.start) / duration;
            done = t >= 1;
            amount = fireAmount(t);
         }
         if (done) {
            this._fires.delete(compositor);
            data.shadowEffect.setFire(null);
            this._setClip(data.metaWindow);   // back to the shadow's own size
            continue;
         }
         fire.amount = amount;
         data.shadowEffect.setFire({ amount: amount, time: now - fire.flameStart,
                                     height: this._fireHeight(),
                                     scale: St.ThemeContext.get_for_stage(global.stage).scale_factor });
      }
      if (this._fires.size === 0)
         this._stopFireAnimation();
   }

   // A window that gets focus while its flames are dying down (after losing focus, or near the
   // end of its fire) flares up again from their current strength and burns a full fire from
   // there. Returns true if the window has a fire (dying or not), so no new one is needed.
   _reigniteFire(metaWindow) {
      let compositor = metaWindow.get_compositor_private();
      let fire = compositor ? this._fires.get(compositor) : null;
      if (!fire)
         return false;
      if (fire.start === null)
         return true;   // not on screen yet; it starts as soon as it is
      let now = GLib.get_monotonic_time() / 1000000;
      let duration = Math.max(0.5, this.shadowFireDuration || 2.5);
      let dyingDown = fire.dying || (now - fire.start) / duration >= FIRE_DIE_DOWN_START;
      if (dyingDown) {
         // Start partway into the flare-up, at the strength the flames have now
         let amount = Math.min(1, Math.max(0, fire.amount ?? 0));
         fire.start = now - amount * FIRE_FLARE_UP * duration;
         fire.dying = null;
      }
      return true;
   }

   // A burning window that isn't the focused one any more goes straight into its die-down, from
   // however strong its flames are now. focusWindow: the newly focused window (or null).
   _fireFocusLost(focusWindow) {
      if (!this._fires || this._fires.size === 0)
         return;
      let now = GLib.get_monotonic_time() / 1000000;
      let duration = Math.max(0.5, this.shadowFireDuration || 2.5);
      for (let [compositor, fire] of this._fires) {
         let data = compositor._roundedCornerData;
         if (!data || data.metaWindow === focusWindow || fire.dying)
            continue;
         if (fire.start === null) {
            // Not on screen yet: nothing has burned, so just drop it (on the next frame)
            fire.dying = { start: now, amount: 0 };
         } else if ((now - fire.start) / duration < FIRE_DIE_DOWN_START) {
            fire.dying = { start: now, amount: fire.amount ?? 0 };
         }
         // else it is already dying down on its own
      }
   }

   _stopFireAnimation() {
      if (this._fireTimeline) {
         this._fireTimeline.stop();
         this._fireTimeline.run_dispose();
         this._fireTimeline = null;
      }
   }

   // True if this window's shadow gets the chosen colour: always for the focused window,
   // and for every window if "Colour every window's shadow" is on. Others get a black shadow.
   _hasColorShadow(metaWindow) {
      return this.shadowColorMode !== "black" && (this.shadowColorAllWindows || this._isFocused(metaWindow));
   }

   // The rounding data of the windows whose rainbow shadow should turn: the focused window,
   // or every coloured window if "Colour every window's shadow" is on.
   // visibleOnly: leave out windows that aren't on screen (minimized, on another workspace).
   _getRainbowWindows(visibleOnly) {
      if (!this.shadowEnabled || this.shadowColorMode !== "rainbow" || !(this.shadowRainbowTurnTime > 0))
         return [];
      let windows = this.shadowColorAllWindows ? global.display.list_windows(0) : [global.display.get_focus_window()];
      let result = [];
      for (let window of windows) {
         let compositor = window ? window.get_compositor_private() : null;
         let data = compositor ? compositor._roundedCornerData : null;
         if (!data || !data.shadowEffect || !data.shadowActor || !data.shadowActor.visible)
            continue;
         if (visibleOnly && !(compositor.visible && compositor.mapped))
            continue;
         result.push(data);
      }
      return result;
   }

   // Run the rainbow timeline only while there is something to turn, so a desktop without
   // turning rainbows doesn't keep the compositor busy. With only the focused window coloured,
   // a window keeps its last colours when it loses focus (it then turns black anyway).
   _updateRainbowAnimation() {
      let wanted = this._getRainbowWindows(false).length > 0;
      if (wanted && !this._rainbowTimeline) {
         this._rainbowTimeline = newFrameTimeline(() => this._onRainbowFrame());
      } else if (!wanted && this._rainbowTimeline) {
         this._stopRainbowAnimation();
      }
   }

   _stopRainbowAnimation() {
      if (this._rainbowTimeline) {
         this._rainbowTimeline.stop();
         this._rainbowTimeline.run_dispose();
         this._rainbowTimeline = null;
      }
   }

   _onRainbowFrame() {
      if (this._getRainbowWindows(false).length === 0) {
         // The windows were unrounded or closed without a focus or settings change
         this._stopRainbowAnimation();
         return;
      }
      // From the clock rather than the timeline, so the speed can change without a jump, and
      // all windows turn in step. Negative: hue_offset moves colours anticlockwise, this turns
      // them clockwise. Hidden windows aren't repainted; they catch up when shown again.
      let seconds = GLib.get_monotonic_time() / 1000000;
      let turns = 1 - (seconds / this.shadowRainbowTurnTime) % 1;
      for (let data of this._getRainbowWindows(true))
         data.shadowEffect.setHueOffset(turns);
   }

   _windowAdded(display, metaWindow) {
      this._watchWindowState(metaWindow);
      this._waitForFirstFrame(metaWindow);
      this._roundWindow(metaWindow);
      this._updateRainbowAnimation();
   }

   // Hold off rounding a new window until its first frame has been drawn (see
   // FIRST_FRAME_TIMEOUT_MS). _roundWindow() does nothing for the window while it waits.
   _waitForFirstFrame(metaWindow) {
      let compositor = metaWindow.get_compositor_private();
      if (!HAS_FIRST_FRAME_SIGNAL || !compositor || compositor._roundedCornersWaiting)
         return;
      let waiting = { compositor: compositor, frameId: 0, destroyId: 0, timeoutId: 0 };
      compositor._roundedCornersWaiting = waiting;
      this._waitingWindows.add(waiting);
      let done = (round) => {
         this._stopWaiting(waiting);
         if (round)
            this._updateWindow(metaWindow);
      };
      waiting.frameId = compositor.connect("first-frame", () => done(true));
      waiting.destroyId = compositor.connect("destroy", () => done(false));
      waiting.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FIRST_FRAME_TIMEOUT_MS, () => {
         waiting.timeoutId = 0;
         done(true);
         return GLib.SOURCE_REMOVE;
      });
   }

   _stopWaiting(waiting) {
      if (!this._waitingWindows.delete(waiting))
         return;
      let compositor = waiting.compositor;
      if (waiting.frameId)
         compositor.disconnect(waiting.frameId);
      if (waiting.destroyId)
         compositor.disconnect(waiting.destroyId);
      if (waiting.timeoutId)
         GLib.source_remove(waiting.timeoutId);
      compositor._roundedCornersWaiting = undefined;
   }

   _windowMapped(_wm, actor) {
      if (getSurfaceActor(actor)) {
         this._updateWindow(actor.meta_window);
         return;
      }
      if (this._signalManager.isConnected("actor-added", actor))
         return;

      // XWayland can map a window before attaching its surface.
      let stopWatching = () => {
         this._signalManager.disconnect("actor-added", actor);
         this._signalManager.disconnect("destroy", actor);
      };
      this._signalManager.connect(actor, "destroy", stopWatching);
      this._signalManager.connect(actor, "actor-added", () => {
         if (getSurfaceActor(actor)) {
            stopWatching();
            this._updateWindow(actor.meta_window);
         }
      });
   }

   // Watch a window's maximized/tiled/fullscreen state so its rounding can be removed and
   // restored as it changes. This is separate from the per-window rounding data, which
   // is removed while the window isn't rounded.
   _watchWindowState(metaWindow) {
      if (metaWindow._roundedCornerStateIds)
         return;
      let update = () => this._updateWindow(metaWindow);
      metaWindow._roundedCornerStateIds = [
         metaWindow.connect("notify::maximized-horizontally", update),
         metaWindow.connect("notify::maximized-vertically", update),
         metaWindow.connect("notify::fullscreen", update),
         metaWindow.connect("notify::tile-mode", update),
         // Some toolkits set the window type after the window is mapped
         metaWindow.connect("notify::window-type", update),
         metaWindow.connect("unmanaged", () => this._unwatchWindowState(metaWindow)),
      ];
   }

   _unwatchWindowState(metaWindow) {
      let ids = metaWindow._roundedCornerStateIds;
      if (ids) {
         for (let id of ids)
            metaWindow.disconnect(id);
         metaWindow._roundedCornerStateIds = undefined;
      }
   }

   // Round or unround one window to match the current settings and its current state
   _updateWindow(metaWindow) {
      let compositor = metaWindow.get_compositor_private();
      if (!compositor)
         return;
      let rounded = !!compositor._roundedCornerData;
      let wanted = this._getSettings(metaWindow) !== null;
      if (rounded && !wanted)
         this._unroundWindow(compositor);
      else if (!rounded && wanted)
         this._roundWindow(metaWindow);
      this._updateRainbowAnimation();
   }

   disable() {
      this._endPick();
      this._stopRainbowAnimation();
      this._stopFireAnimation();
      this._fires.clear();
      // Stop watching for new windows, focus changes and settings changes
      this._signalManager.disconnectAllSignals();
      this._cancelScaleRefresh();
      for (let waiting of [...this._waitingWindows])
         this._stopWaiting(waiting);
      if (this._themeChangeTimeoutId) {
         GLib.source_remove(this._themeChangeTimeoutId);
         this._themeChangeTimeoutId = 0;
      }
      if (this._themeCancellable) {
         this._themeCancellable.cancel();
         this._themeCancellable = null;
      }
      this._interfaceSettings = null;
      // When the user disables (or removes) Rounded Corners, take the theme override stylesheet out of gtk.css. Not when
      // Cinnamon is restarting or the session is ending (the extension is still in enabled-extensions then): Cinnamon
      // reads gtk.css when it starts, before enable() could add the import back.
      let stillEnabled = global.settings.get_strv("enabled-extensions").some( (entry) => entry === UUID || entry.startsWith(UUID + "!") );
      if (!stillEnabled)
         syncThemeCss(false);
      // If disable was called to remove the extension entirely rather than a reload
      // we can reset the "new-install" value so that if the user adds the extension
      // again in the future, we can show the welcome notification again!
      let err = new Error();
      if (err.stack.includes("unloadRemovedExtensions@"))
         this.settings.setValue("new-install", 1);
      this.settings.finalize();
      // Remove the effect from any rounded windows
      let windows = global.display.list_windows(0);
      for (let i = 0; i < windows.length; i++) {
         this._unwatchWindowState(windows[i]);
         let compositor = windows[i].get_compositor_private();
         if (compositor && compositor._roundedCornerData) {
            this._unroundWindow(compositor);
         }
      }
      // Tell other extensions. The notifier stays published (and their handlers connected) so they
      // hear about it when this extension is enabled again.
      if (this._notifier) {
         this._notifier.enabled = false;
         this._notify("disabled");
         this._notifier = null;
      }
   }

   // Emit a signal on the notifier, never letting another extension's handler break us
   _notify(signal, ...args) {
      if (!this._notifier)
         return;
      try {
         this._notifier.emit(signal, ...args);
      } catch (e) {
         logError(e, `RoundedCorners: a "${signal}" handler failed`);
      }
   }

   _roundWindow(metaWindow) {
      // The window's compositor actor (MetaWindowActor). Muffin paints its own
      // shadow for server-side decorated windows on this actor, which enlarges the
      // offscreen texture of any effect added here. So the effect goes on the
      // surface actor (the window's image only), whose texture always matches its size.
      let compositor = metaWindow.get_compositor_private();
      if (!compositor || compositor._roundedCornerData || compositor._roundedCornersWaiting)
         return;
      let surface = getSurfaceActor(compositor);
      if (!surface)
         return;

      // Get the settings that apply to this window (null = don't round it)
      let windowSettings = this._getSettings(metaWindow);

      if (windowSettings) {
         let {radius: corner_radius, top, bottom} = windowSettings;
         debugMsg( `a window effect is being applied! radius: ${corner_radius}  ${top}  ${bottom}` );
         // A signal manager for this window
         let signalManager = new SignalManager.SignalManager(null);

         // Get an effect (a pooled one if there is one, see effect_base.js) and add it to the window's surface
         let cornerEffect = CornerEffect.acquireCornerEffect( this.metaData.uuid, {radius: corner_radius, corners_top: top, corners_bottom: bottom}, this._getBorderSettings(metaWindow) );
         // The padding effect goes *after* the corner effect: it only enlarges the area
         // Clutter redraws (for the shadow), not the corner effect's texture
         let paddingEffect = new CornerEffect.ShadowPaddingEffect();
         surface.add_effect_with_name( CORNER_EFFECT_NAME, cornerEffect );
         surface.add_effect_with_name( PADDING_EFFECT_NAME, paddingEffect );

         // The shadow: a plain actor inside the window actor, below everything else in it,
         // so it moves, fades and hides with the window. Its own content is ignored by
         // the shadow shader; the background just gives it something to paint.
         let shadowActor = new Clutter.Actor({ reactive: false });
         shadowActor.set_background_color(new Clutter.Color({ red: 0, green: 0, blue: 0, alpha: 255 }));
         let shadowEffect = CornerEffect.acquireShadowEffect(this.metaData.uuid);
         shadowActor.add_effect_with_name( SHADOW_EFFECT_NAME, shadowEffect );
         compositor.insert_child_at_index(shadowActor, 0);

         // Turn off Muffin's shadow for this window: it doesn't follow the rounded
         // corners, and Muffin leaves it out under the frame, so the cut-off corners
         // would show un-shadowed desktop. Remember the old mode so it can be restored.
         let oldShadowMode = null;
         if ("shadow_mode" in compositor) {
            oldShadowMode = compositor.shadow_mode;
            compositor.shadow_mode = SHADOW_MODE_FORCED_OFF;
         }

         // Add rounding data to the compositor while rounding is in effect
         // Publish the corner radius for other extensions (e.g. Blur Cinnamon): [top, bottom]
         // in logical pixels, or null for corners this extension isn't rounding. null means
         // "not handled here": the theme or app may still round those corners itself, so the
         // other extension should treat them as it would a window this extension doesn't
         // round. Only set while this extension is rounding the window; undefined otherwise.
         metaWindow._roundedCornersRadius = [top ? corner_radius : null, bottom ? corner_radius : null];
         this._notify("radius-changed", metaWindow);

         compositor._roundedCornerData = { metaWindow: metaWindow, signalManager: signalManager, surface: surface, effect: cornerEffect, padding: paddingEffect,
                                           shadowActor: shadowActor, shadowEffect: shadowEffect,
                                           radius: corner_radius, top: top, bottom: bottom, shaded: false, oldShadowMode: oldShadowMode,
                                           subsurfaces: new Map() };
         this._setClip(metaWindow);

         // Add listeners for this window
         signalManager.connect(compositor, "destroy", () => this._unroundWindow(compositor) );
         // Wayland subsurfaces come and go (Muffin rebuilds the window's surface actors when
         // they do); each one that reaches a rounded corner needs a corner effect of its own
         signalManager.connect(compositor, "actor-added", () => this._setClip(metaWindow) );
         signalManager.connect(compositor, "actor-removed", () => this._setClip(metaWindow) );
         // notify::size follows the actor's real size, i.e. what the app has actually drawn.
         // size-changed fires earlier, as soon as Muffin asks for a new size; _setClip() then
         // keeps the old geometry until the surface catches up, so it is harmless, and it
         // still catches state changes (e.g. shading) that don't change the actor's size.
         signalManager.connect(compositor, "notify::size", () => this._setClip(metaWindow) );
         signalManager.connect(metaWindow, "size-changed", () => this._setClip(metaWindow) );
         // The surface gets its new size when the app's new pixmap arrives, which can be after
         // both of the above (and Muffin doesn't resize the window actor at all while a window
         // effect, e.g. restore, is running). _setClip() only takes new edge gaps once the surface
         // matches the buffer rect, so it has to run again when the surface catches up.
         signalManager.connect(surface, "notify::size", () => this._setClip(metaWindow) );
         // The gaps can also change with a move alone, e.g. when an app changes its
         // _GTK_FRAME_EXTENTS (Electron apps do on restore) and only the buffer's position moves
         signalManager.connect(metaWindow, "position-changed", () => this._checkEdges(metaWindow) );
         // Keep the gaps from the moment the window is minimized (see _setClip()). When it is
         // restored, stop keeping them after a second at the latest, in case nothing else does.
         signalManager.connect(metaWindow, "notify::minimized", () => {
            let data = compositor._roundedCornerData;
            if (!data)
               return;
            if (data.holdTimeoutId) {
               GLib.source_remove(data.holdTimeoutId);
               data.holdTimeoutId = 0;
            }
            if (!metaWindow.minimized) {
               data.holdTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
                  data.holdTimeoutId = 0;
                  if (compositor._roundedCornerData === data && data.holdEdges && !metaWindow.minimized) {
                     data.holdEdges = false;
                     this._setClip(metaWindow);
                  }
                  return GLib.SOURCE_REMOVE;
               });
            }
            this._setClip(metaWindow);
         });
         signalManager.connect(metaWindow, "focus", () => this._setClip(metaWindow) );

         // Focused before it could be rounded: start its fire now
         let pending = metaWindow._roundedCornersFirePending;
         if (pending) {
            metaWindow._roundedCornersFirePending = undefined;
            if (GLib.get_monotonic_time() / 1000 - pending < FIRE_PENDING_MS)
               this._startFire(metaWindow);
         }
      }
   }

   _setClip(metaWindow) {
      let compositor = metaWindow.get_compositor_private();
      let data = compositor ? compositor._roundedCornerData : null;
      if (!data)
         return;

      // Muffin can replace a window's surface actor; if so move the effect to the new one
      let surface = getSurfaceActor(compositor);
      if (surface && surface !== data.surface) {
         // A former subsurface can become the main one: it gets the main effects instead
         this._removeSubsurfaceEffect(data, surface);
         this._removeEffects(data);
         // If the old surface was destroyed with the effects on it, reattaching them would log
         // criticals (see effect_base.js), so use new ones where the old ones can be freed. The
         // padding effect is a plain Clutter.Effect, always cheap to replace.
         if (CornerEffect.shouldReplaceEffect(data.effect)) {
            CornerEffect.releaseCornerEffect(data.effect);
            data.effect = CornerEffect.acquireCornerEffect( this.metaData.uuid, {radius: data.radius, corners_top: data.top, corners_bottom: data.bottom}, this._getBorderSettings(metaWindow) );
         }
         data.padding = new CornerEffect.ShadowPaddingEffect();
         surface.add_effect_with_name( CORNER_EFFECT_NAME, data.effect );
         surface.add_effect_with_name( PADDING_EFFECT_NAME, data.padding );
         // Follow the new surface's size instead of the old one's (see _roundWindow())
         try {
            data.signalManager.disconnect("notify::size", data.surface);
         } catch (e) {
         }
         data.signalManager.connect(surface, "notify::size", () => this._setClip(metaWindow) );
         data.surface = surface;
      }

      // The surface covers the buffer rect (window + any client-side shadow or
      // invisible borders). Clip to the visible frame rect, relative to the buffer.
      let frame = metaWindow.get_frame_rect();
      let buffer = metaWindow.get_buffer_rect();
      // The gap between the buffer and frame rects on each side (invisible borders or a
      // client-side shadow). It doesn't change while the window is being resized.
      let edges = { left: frame.x - buffer.x, top: frame.y - buffer.y,
                    right: buffer.x + buffer.width - (frame.x + frame.width),
                    bottom: buffer.y + buffer.height - (frame.y + frame.height) };
      // The frame and buffer rects are the geometry Muffin has asked for, and they change as
      // soon as the mouse moves during a resize. The surface still shows the last frame the app
      // drew, at its old size and position, until the app catches up. Size the clip from the
      // surface itself so it always matches what is on screen; otherwise, when resizing from the
      // left edge, the clip and shadow overshoot or cut into the right edge on every motion.
      // Only trust the edge gaps when the surface and buffer rect agree, else use the last ones.
      let surfaceWidth = data.surface ? Math.round(data.surface.width) : buffer.width;
      let surfaceHeight = data.surface ? Math.round(data.surface.height) : buffer.height;
      // A minimized app doesn't redraw. If it changes its buffer anyway (Electron drops its
      // client-side shadow margins when minimized and adds them back when restored), X keeps the
      // old pixels, anchored at the top left: the picture still has the old gaps at its left and
      // top and is cut off at the right and bottom, even though the surface is the size of the
      // new buffer rect. So from the moment a window is minimized, keep the gaps it had. They are
      // trusted again once it is restored and the surface has changed size since (the picture
      // for the restored buffer rect), or the rects agree with the kept gaps anyway (the usual
      // case, an app that changed nothing), or after a short while (see _roundWindow()).
      let minimized = !!metaWindow.minimized;
      if (minimized && data.edges) {
         data.holdEdges = true;
         data.holdSize = [surfaceWidth, surfaceHeight];
      }
      let sizeMatches = (surfaceWidth === buffer.width && surfaceHeight === buffer.height);
      if (data.holdEdges && !minimized && sizeMatches) {
         let e = data.edges;
         if ((e.left === edges.left && e.top === edges.top && e.right === edges.right && e.bottom === edges.bottom) ||
             surfaceWidth !== data.holdSize[0] || surfaceHeight !== data.holdSize[1])
            data.holdEdges = false;
      }
      if ((sizeMatches && !data.holdEdges) || !data.edges) {
         data.edges = edges;
         // The size of the frame in the picture these gaps belong to
         data.frameSize = [frame.width, frame.height];
      }
      // A shaded window keeps its full-size frame rect, but only its title bar is shown
      // (the surface shrinks to it). The bottom of a shaded title bar is square.
      let shaded = metaWindow.is_shaded();
      let rect;
      if (shaded) {
         rect = { x: edges.left, y: edges.top, width: frame.width,
                  height: this._getShadedHeight(metaWindow, frame, buffer) };
      } else {
         edges = data.edges;
         rect = { x: edges.left, y: edges.top,
                  width: Math.max(1, surfaceWidth - edges.left - edges.right),
                  height: Math.max(1, surfaceHeight - edges.top - edges.bottom) };
         if (data.holdEdges) {
            // The picture's frame starts at the kept gaps and runs to its old size, or to the
            // edge of the surface if X cut it off there
            rect.width = Math.max(1, Math.min(data.frameSize[0], surfaceWidth - edges.left));
            rect.height = Math.max(1, Math.min(data.frameSize[1], surfaceHeight - edges.top));
            edges = { left: edges.left, top: edges.top,
                      right: Math.max(0, surfaceWidth - edges.left - rect.width),
                      bottom: Math.max(0, surfaceHeight - edges.top - rect.height) };
         }
      }
      let bottom = data.bottom && !shaded;
      if (data.effect.corners_bottom !== bottom)
         data.effect.corners_bottom = bottom;
      if (data.shaded !== shaded) {
         data.shaded = shaded;
         // Tell other extensions the bottom corners aren't rounded while shaded
         metaWindow._roundedCornersRadius = [data.top ? data.radius : null, bottom ? data.radius : null];
         this._notify("radius-changed", metaWindow);
      }
      let inset = Object.assign({}, CLIP_INSETS[metaWindow.get_wm_class()] || NO_INSET);
      // Don't let the outset reach past the surface (e.g. maximized/tiled CSD windows,
      // or apps without invisible borders, where the buffer rect equals the frame rect)
      for (let side of ["left", "top", "right", "bottom"])
         inset[side] = Math.max(inset[side] - BORDER_OUTSET, -edges[side]);
      // rect is already relative to the surface (= the buffer rect)
      let clip = [rect.x + inset.left, rect.y + inset.top,
                  rect.width - inset.left - inset.right, rect.height - inset.top - inset.bottom];
      data.effect.clip = clip;
      // The custom border colour depends on focus
      let border = this._getBorderSettings(metaWindow);
      data.effect.setBorder(border);
      this._syncSubsurfaces(metaWindow, data, clip, bottom, border);

      // Shadow: the same size for focused and unfocused windows (so its texture isn't
      // re-allocated on every focus change), only its strength differs.
      let shadow = this._getShadowSettings(metaWindow);
      let margin = shadow.size > 0 ? Math.ceil(shadow.size + shadow.offsetY) + 2 : 0;
      // A burning window's shadow actor also has to hold the flames
      if (this._fires && this._fires.has(compositor))
         margin = Math.max(margin, Math.ceil(this._fireHeight()) + 2);
      data.effect.updateTextureGeometry();
      // Make Clutter redraw the shadow area along with the window
      data.padding.setBox(clip[0] - margin, clip[1] - margin, clip[0] + clip[2] + margin, clip[1] + clip[3] + margin);
      if (margin > 0) {
         // The surface sits at (0, 0) in the window actor, so clip coordinates work for both
         let width = clip[2] + 2 * margin, height = clip[3] + 2 * margin;
         data.shadowActor.set_position(clip[0] - margin, clip[1] - margin);
         data.shadowActor.set_size(width, height);
         // The shadow's top corners are always rounded, even when the window's aren't:
         // many themes round the title bar themselves, and a square shadow would leave the
         // see-through bit outside the theme's curve unshadowed (the shadow isn't drawn
         // under the window). Under an opaque square title bar the extra shadow is hidden.
         // Bottom corners follow the setting, since they are more often translucent.
         data.shadowEffect.update(width, height, [margin, margin, margin + clip[2], margin + clip[3]],
                                  Object.assign({ radius: data.effect.effectiveRadius, top: true, bottom: bottom,
                                                  cutoutInset: BORDER_OUTSET + 1 }, shadow));
         data.shadowActor.show();
      } else {
         data.shadowActor.hide();
      }
   }

   // Called when a window moves: redo the clip only if the gaps between its buffer and frame
   // rects are no longer the ones the clip was made with. Cheap, as it runs on every motion
   // of a window drag.
   _checkEdges(metaWindow) {
      let compositor = metaWindow.get_compositor_private();
      let data = compositor ? compositor._roundedCornerData : null;
      if (!data)
         return;
      let old = data.edges;
      let frame = metaWindow.get_frame_rect();
      let buffer = metaWindow.get_buffer_rect();
      if (!old || old.left !== frame.x - buffer.x || old.top !== frame.y - buffer.y ||
          old.right !== buffer.x + buffer.width - (frame.x + frame.width) ||
          old.bottom !== buffer.y + buffer.height - (frame.y + frame.height))
         this._setClip(metaWindow);
   }

   // The visible height of a shaded window: its title bar plus the frame's visible bottom
   // border. Muffin shrinks a shaded window's frame to borders.total.top + borders.total.bottom;
   // frame_rect_to_client_rect() takes off the visible borders, so the difference is their sum.
   _getShadedHeight(metaWindow, frame, buffer) {
      // The most the surface can show below the top of the frame rect
      let available = buffer.y + buffer.height - frame.y;
      let height = 0;
      try {
         let client = metaWindow.frame_rect_to_client_rect(frame);
         if (client)
            height = frame.height - client.height;
      } catch (e) {
      }
      // Fallback (or a window without a Muffin frame): the shrunken buffer, less the invisible
      // border at the bottom, assumed to be as wide as the one at the side
      if (!(height > 0) || height > available)
         height = available - (frame.x - buffer.x);
      return Math.max(1, Math.min(height, available));
   }

   _unroundWindow(compositor) {
      let data = compositor._roundedCornerData;
      if (data) {
         debugMsg( "unrounding a window" );
         data.signalManager.disconnectAllSignals();
         if (data.holdTimeoutId) {
            GLib.source_remove(data.holdTimeoutId);
            data.holdTimeoutId = 0;
         }
         this._removeEffects(data);
         for (let sub of Array.from(data.subsurfaces.keys()))
            this._removeSubsurfaceEffect(data, sub);
         // Back to the pools for the next window. The shadow effect is detached before its actor is
         // destroyed, so that it can be reused.
         CornerEffect.releaseCornerEffect(data.effect);
         CornerEffect.releaseShadowEffect(data.shadowEffect);
         data.effect = data.shadowEffect = null;
         if (data.shadowActor)
            data.shadowActor.destroy();
         // Give the window its Muffin shadow back
         if (data.oldShadowMode !== null && "shadow_mode" in compositor)
            compositor.shadow_mode = data.oldShadowMode;
         compositor._roundedCornerData = undefined;
         if (data.metaWindow) {
            data.metaWindow._roundedCornersRadius = undefined;
            this._notify("radius-changed", data.metaWindow);
         }
      }
   }

   _getAppForWindow(metaWindow) {
      let app = this._windowTracker.get_window_app(metaWindow);
      if (!app) {
        app = this._windowTracker.get_app_from_pid(metaWindow.get_pid());
      }
      if (app)
         return app;
      return null;
   }

   // Returns {radius, top, bottom} for a window that should be rounded, or null if it shouldn't.
   //  - "auto-include" on:  every normal window, with the "corner-radius", "corners-top" and
   //                        "corners-bottom" settings, unless it's enabled in the exclusion list.
   //  - "auto-include" off: only windows enabled in the inclusion list, with that entry's settings.
   _getSettings(metaWindow) {
      if (!ROUNDED_TYPES.includes(metaWindow.get_window_type()))
         return null;
      // Never round fullscreen windows, and optionally not maximized or tiled ones
      if (metaWindow.is_fullscreen())
         return null;
      if (this.disableMaximized && metaWindow.get_maximized() === Meta.MaximizeFlags.BOTH)
         return null;
      // Optionally not tiled ones (half or quarter screen), matching how Cinnamon squares
      // the title bar of a tiled window
      if (this.disableTiled && metaWindow.tile_mode !== undefined && metaWindow.tile_mode !== Meta.TileMode.NONE)
         return null;

      let ids = this._getWindowIds(metaWindow);
      let result = null;
      if (this.autoInclude) {
         let excluded = (this.exclusionList || []).some(entry => entry.enabled && this._idMatches(entry.application, ids));
         if (!excluded)
            result = { radius: this.cornerRadius, top: this.cornersTop, bottom: this.cornersBottom };
      } else {
         let entry = (this.inclusionList || []).find(entry => entry.enabled && this._idMatches(entry.application, ids));
         if (entry)
            result = { radius: entry.corner_radius, top: entry.corner_top, bottom: entry.corner_bottom };
      }
      // Nothing to round
      if (result && (result.radius <= 0 || (!result.top && !result.bottom)))
         result = null;
      return result;
   }

   // Remove the corner and padding effects from whatever actor they are on
   _removeEffects(data) {
      for (let effect of [data.effect, data.padding]) {
         let actor = effect ? effect.get_actor() : null;
         if (actor)
            actor.remove_effect(effect);
      }
   }

   // Give the window's Wayland subsurfaces that reach a rounded corner a corner effect of their
   // own, with the main surface's clip moved into their coordinates, and take it off the others.
   // clip is relative to the main surface; bottom says whether the bottom corners are rounded.
   _syncSubsurfaces(metaWindow, data, clip, bottom, border) {
      let compositor = metaWindow.get_compositor_private();
      let main = data.surface;
      if (!compositor || !main)
         return;
      // Subsurfaces sit on top of the main surface, so the corners show the first one that
      // reaches them. Only those need the (offscreen) effect; ones inside the window don't.
      let reach = Math.ceil(data.radius) + BORDER_OUTSET + 1;
      let corners = [];
      if (data.top)
         corners.push([clip[0], clip[1]], [clip[0] + clip[2] - reach, clip[1]]);
      if (bottom)
         corners.push([clip[0], clip[1] + clip[3] - reach], [clip[0] + clip[2] - reach, clip[1] + clip[3] - reach]);
      // The shader can't sample the window's own edge where a subsurface's edge is (the clip runs
      // past it), so "match" falls back to "automatic" there
      let subBorder = Object.assign({}, border);
      if (subBorder.mode === CornerEffect.BorderMode.MATCH)
         subBorder.mode = CornerEffect.BorderMode.AUTO;

      let keep = new Set();
      for (let sub of getSurfaceActors(compositor)) {
         if (sub === main)
            continue;
         // Position relative to the main surface
         let x = Math.round(sub.x - main.x), y = Math.round(sub.y - main.y);
         let w = Math.round(sub.width), h = Math.round(sub.height);
         if (w <= 0 || h <= 0 || !sub.visible ||
             !corners.some(([cx, cy]) => x < cx + reach && cx < x + w && y < cy + reach && cy < y + h))
            continue;
         keep.add(sub);
         let entry = data.subsurfaces.get(sub);
         if (!entry) {
            let effect = CornerEffect.acquireCornerEffect( this.metaData.uuid, {radius: data.radius, corners_top: data.top, corners_bottom: bottom}, subBorder );
            sub.add_effect_with_name( CORNER_EFFECT_NAME, effect );
            let update = () => this._setClip(metaWindow);
            entry = { effect: effect,
                      ids: ["notify::x", "notify::y", "notify::size", "notify::visible"].map(name => sub.connect(name, update)) };
            // The effect is still attached while "destroy" is emitted, so it can be detached
            // and pooled here (once the actor is gone it couldn't be reused, see effect_base.js)
            entry.ids.push(sub.connect("destroy", () => {
               if (data.subsurfaces.get(sub) === entry) {
                  data.subsurfaces.delete(sub);
                  CornerEffect.releaseCornerEffect(entry.effect);
               }
            }));
            data.subsurfaces.set(sub, entry);
         }
         let effect = entry.effect;
         if (effect.corners_bottom !== bottom)
            effect.corners_bottom = bottom;
         effect.clip = [clip[0] - x, clip[1] - y, clip[2], clip[3]];
         effect.setBorder(subBorder);
         effect.updateTextureGeometry();
      }
      for (let sub of Array.from(data.subsurfaces.keys())) {
         if (!keep.has(sub))
            this._removeSubsurfaceEffect(data, sub);
      }

      // Muffin restacks the surface actors when it rebuilds them, which can push the shadow
      // actor above the window. Keep it below the lowest surface.
      let shadow = data.shadowActor;
      if (shadow && shadow.get_parent() === compositor) {
         let children = compositor.get_children();
         let surfaces = getSurfaceActors(compositor);
         let lowest = children.find(child => surfaces.includes(child));
         if (lowest && children.indexOf(shadow) > children.indexOf(lowest))
            compositor.set_child_below_sibling(shadow, lowest);
      }
   }

   _removeSubsurfaceEffect(data, sub) {
      let entry = data.subsurfaces ? data.subsurfaces.get(sub) : null;
      if (!entry)
         return;
      data.subsurfaces.delete(sub);
      for (let id of entry.ids)
         sub.disconnect(id);
      // Detaches it from the subsurface and pools it (or drops it, see effect_base.js)
      CornerEffect.releaseCornerEffect(entry.effect);
   }

   // The shadow settings in the form CornerEffect.setShadow() expects
   _getShadowSettings(metaWindow) {
      if (!this.shadowEnabled)
         return { size: 0, opacity: 0, offsetY: 0 };
      let focused = this._isFocused(metaWindow);
      // The size and offset settings are in logical pixels: scale them on HiDPI desktops,
      // as the corner radius is, so the shadow looks the same at every scale factor
      let scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
      return {
         size: this.shadowSize * scale,
         opacity: (focused ? this.shadowOpacity : this.shadowUnfocusedOpacity) / 100,
         offsetY: this.shadowOffset * scale,
         ...this._getShadowColorSettings(metaWindow)
      };
   }

   // The colour part of the shadow settings: a plain black shadow unless this window gets colour
   _getShadowColorSettings(metaWindow) {
      if (!this._hasColorShadow(metaWindow))
         return { colorMode: 0, glow: 0 };
      return {
         colorMode: SHADOW_COLOR_MODES[this.shadowColorMode] ?? 0,
         color1: tryParseColor(this.shadowColor) || [0, 0, 0, 1],
         color2: tryParseColor(this.shadowColor2) || [0, 0, 0, 1],
         angle: this.shadowGradientAngle || 0,
         glow: (this.shadowGlow || 0) / 100
      };
   }

   // The border settings in the form CornerEffect.setBorder() expects
   _getBorderSettings(metaWindow) {
      // The Custom option's value is "custom-colors": Cinnamon's settings window hides any
      // combobox option whose value is exactly "custom" (it is reserved in xlet-settings.py)
      let modes = { none: CornerEffect.BorderMode.NONE, auto: CornerEffect.BorderMode.AUTO, match: CornerEffect.BorderMode.MATCH,
                    "custom-colors": CornerEffect.BorderMode.CUSTOM };
      let focused = this._isFocused(metaWindow);
      // "Use the theme's accent colour" replaces the chosen colour with the GTK theme's accent for
      // the focused window or for all windows; the chosen colours are the fallback for themes
      // that don't define an accent colour.
      let globalColor = parseColor(focused ? this.borderColor : this.borderColorUnfocused);
      let useAccent = this.borderThemeAccent === "all" || (this.borderThemeAccent === "focused" && focused);
      if (useAccent && this._themeAccentColor) {
         let [r, g, b, a] = this._themeAccentColor;
         // With "All windows", other windows get a fainter accent so the focused window still stands out
         if (!focused)
            a *= Math.max(0, Math.min(100, this.borderAccentUnfocusedOpacity ?? 40)) / 100;
         globalColor = [r, g, b, a];
      }
      // An enabled entry in the application border list overrides the global border settings.
      // An empty or unparsable colour falls back to the global colour.
      let ids = this._getWindowIds(metaWindow);
      let entry = (this.borderAppList || []).find(entry => entry.enabled && this._idMatches(entry.application, ids));
      if (entry) {
         return {
            mode: modes[entry.mode] ?? CornerEffect.BorderMode.NONE,
            width: Math.max(1, Math.min(4, entry.width ?? this.borderWidth)),
            contrast: Math.max(0, Math.min(100, entry.contrast ?? this.borderContrast)) / 100,
            color: tryParseColor(focused ? entry.color : entry.color_unfocused) || globalColor
         };
      }
      return {
         mode: modes[this.borderMode] ?? CornerEffect.BorderMode.NONE,
         width: this.borderWidth,
         contrast: this.borderContrast / 100,
         color: globalColor
      };
   }

   _isFocused(metaWindow) {
      return metaWindow.has_focus ? metaWindow.has_focus() : (metaWindow === global.display.get_focus_window());
   }

   // The names a window can be matched by: its desktop file id (with and without
   // ".desktop") and its WM_CLASS class and instance names, all lower case.
   _getWindowIds(metaWindow) {
      let ids = [];
      let app = this._getAppForWindow(metaWindow);
      let appId = app ? app.get_id() : null;
      if (appId) {
         appId = appId.toLowerCase();
         ids.push(appId, appId.replace(/\.desktop$/, ""));
      }
      let wmClass = metaWindow.get_wm_class();
      if (wmClass)
         ids.push(wmClass.toLowerCase());
      let wmInstance = metaWindow.get_wm_class_instance();
      if (wmInstance)
         ids.push(wmInstance.toLowerCase());
      return ids;
   }

   // Does a list entry's "Application" field name this window? Case-insensitive, ".desktop" optional.
   // The name may use * (any run of characters) and ? (any one character) as wildcards; it has to
   // match the whole id. Real ids never contain them, and a name used as-is still matches itself.
   _idMatches(application, ids) {
      if (!application)
         return false;
      let name = application.trim().toLowerCase();
      if (name.length === 0)
         return false;
      let bare = name.replace(/\.desktop$/, "");
      if (!/[*?]/.test(name))
         return ids.includes(name) || ids.includes(bare);
      let pattern = this._getWildcardRegex(bare);
      return ids.some(id => pattern.test(id));
   }

   // The compiled form of a wildcard name, cached as the lists are checked for every window on every refresh
   _getWildcardRegex(name) {
      if (!this._wildcardCache)
         this._wildcardCache = new Map();
      let regex = this._wildcardCache.get(name);
      if (!regex) {
         let body = name.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
         // ".desktop" stays optional, as for plain names
         regex = new RegExp(`^${body}(?:\\.desktop)?$`);
         this._wildcardCache.set(name, regex);
      }
      return regex;
   }

   // ---- Window picker ----
   // Started from a button in the settings dialog (see Callbacks below). The user clicks the
   // window they mean and its application is added to one of the list settings. While picking,
   // a transparent modal overlay covers the screen: it highlights the window under the pointer
   // and names it, a click picks it, and Esc, a right-click or a 30 second timeout cancels.
   pickWindow(listKey) {
      if (this._picker)
         return;
      let overlay = new St.Widget({ reactive: true, can_focus: true, x: 0, y: 0,
                                    width: global.screen_width, height: global.screen_height });
      let highlight = new St.Widget({ visible: false,
         style: "border: 2px solid rgba(53,132,228,1); background-color: rgba(53,132,228,0.2); border-radius: 6px;" });
      let highlightLabel = new St.Label({ x: 10, y: 10,
         style: "background-color: rgba(0,0,0,0.8); color: white; padding: 4px 10px; border-radius: 4px; font-weight: bold;" });
      highlight.add_child(highlightLabel);
      overlay.add_child(highlight);
      let hint = new St.Label({ text: getListMessages(listKey).hint,
         style: "background-color: rgba(0,0,0,0.85); color: white; padding: 10px 18px; border-radius: 8px; font-size: 11pt;" });
      overlay.add_child(hint);
      Main.uiGroup.add_child(overlay);
      Main.uiGroup.set_child_above_sibling(overlay, null);
      let monitor = Main.layoutManager.primaryMonitor;
      let [, hintWidth] = hint.get_preferred_width(-1);
      hint.set_position(monitor.x + Math.floor((monitor.width - hintWidth) / 2), monitor.y + 60);

      if (!Main.pushModal(overlay)) {
         overlay.destroy();
         Main.notify(this.metaData.name, _("Couldn't start the window picker. Close any open menus and try again."));
         return;
      }
      this._picker = { overlay: overlay, highlight: highlight, label: highlightLabel, window: null, timeoutId: 0 };
      overlay.grab_key_focus();
      if (Cinnamon.Cursor && Cinnamon.Cursor.CROSSHAIR !== undefined)
         global.set_cursor(Cinnamon.Cursor.CROSSHAIR);

      overlay.connect("motion-event", (actor, event) => {
         let [x, y] = event.get_coords();
         this._pickerHover(x, y);
         return Clutter.EVENT_STOP;
      });
      overlay.connect("button-press-event", () => Clutter.EVENT_STOP);
      overlay.connect("scroll-event", () => Clutter.EVENT_STOP);
      // Act on the release, so it doesn't reach the window underneath once the grab is gone
      overlay.connect("button-release-event", (actor, event) => {
         if (event.get_button() === 1) {
            let [x, y] = event.get_coords();
            let metaWindow = this._windowAtPoint(x, y);
            if (metaWindow) {   // a click on the desktop or a panel just keeps picking
               this._endPick();
               this._addWindowToList(metaWindow, listKey);
            }
         } else {
            this._endPick();
         }
         return Clutter.EVENT_STOP;
      });
      overlay.connect("key-press-event", (actor, event) => {
         if (event.get_key_symbol() === Clutter.KEY_Escape)
            this._endPick();
         return Clutter.EVENT_STOP;
      });
      // Never leave the desktop grabbed if something goes wrong
      this._picker.timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 30, () => {
         if (this._picker)
            this._picker.timeoutId = 0;
         this._endPick();
         return GLib.SOURCE_REMOVE;
      });

      let [px, py] = global.get_pointer();
      this._pickerHover(px, py);
   }

   _endPick() {
      let picker = this._picker;
      if (!picker)
         return;
      this._picker = null;
      if (picker.timeoutId)
         GLib.source_remove(picker.timeoutId);
      global.unset_cursor();
      Main.popModal(picker.overlay);
      picker.overlay.destroy();
   }

   // Highlight the window under the pointer and show the name it would be added as
   _pickerHover(x, y) {
      let picker = this._picker;
      if (!picker)
         return;
      let metaWindow = this._windowAtPoint(x, y);
      if (metaWindow === picker.window)
         return;
      picker.window = metaWindow;
      if (!metaWindow) {
         picker.highlight.hide();
         return;
      }
      let rect = metaWindow.get_frame_rect();
      picker.highlight.set_position(rect.x, rect.y);
      picker.highlight.set_size(rect.width, rect.height);
      picker.label.text = this._getWindowListName(metaWindow) || _("(unknown application)");
      picker.highlight.show();
   }

   // The topmost visible window on the current workspace whose frame contains (x, y), or null
   _windowAtPoint(x, y) {
      let workspace = global.workspace_manager.get_active_workspace();
      let windows = global.display.list_windows(0).filter(w =>
         ROUNDED_TYPES.includes(w.get_window_type()) && !w.minimized && w.showing_on_its_workspace() &&
         (w.is_on_all_workspaces() || w.get_workspace() === workspace));
      windows = global.display.sort_windows_by_stacking(windows);   // bottom to top
      for (let i = windows.length - 1; i >= 0; i--) {
         let rect = windows[i].get_frame_rect();
         if (x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height)
            return windows[i];
      }
      return null;
   }

   // The name a picked window is added to a list as: its WM_CLASS, or failing that its desktop file id
   _getWindowListName(metaWindow) {
      let wmClass = metaWindow.get_wm_class();
      if (wmClass)
         return wmClass;
      let app = this._getAppForWindow(metaWindow);
      let appId = app ? app.get_id() : null;
      if (appId && !appId.startsWith("window:"))   // "window:N" is Cinnamon's id for windows with no known app
         return appId.replace(/\.desktop$/, "");
      return null;
   }

   // Add the window's application to a list setting, or enable its entry if it's there but disabled
   _addWindowToList(metaWindow, listKey) {
      let messages = getListMessages(listKey);
      let name = this._getWindowListName(metaWindow);
      if (!name) {
         Main.notify(this.metaData.name, _("That window has no WM_CLASS or application id, so it can't be added."));
         return;
      }
      let ids = this._getWindowIds(metaWindow);
      let list = (this.settings.getValue(listKey) || []).map(entry => Object.assign({}, entry));
      // An entry naming this app, or failing that an enabled wildcard entry that already covers it.
      // A disabled wildcard entry is left alone: enabling it could take in other apps as well.
      let isWildcard = entry => /[*?]/.test(entry.application || "");
      let existing = list.find(entry => !isWildcard(entry) && this._idMatches(entry.application, ids)) ||
                     list.find(entry => isWildcard(entry) && entry.enabled && this._idMatches(entry.application, ids));
      let message;
      if (existing && existing.enabled) {
         Main.notify(this.metaData.name, messages.already.format(existing.application));
         return;
      } else if (existing) {
         existing.enabled = true;
         message = messages.enabled.format(existing.application);
      } else {
         list.push(this._newListEntry(listKey, name));
         message = messages.added.format(name);
      }
      this.settings.setValue(listKey, list);
      this._refreshAllWindows();
      Main.notify(this.metaData.name, message);
   }

   // A new list entry with every column at its schema default
   _newListEntry(listKey, application) {
      let entry = {};
      let data = this.settings.settingsData ? this.settings.settingsData[listKey] : null;
      for (let column of (data && data.columns) || [])
         entry[column.id] = column.default;
      entry.enabled = true;
      entry.application = application;
      return entry;
   }

   destroy() {
   }
}

function init(extensionMeta) {
   roundedCorners = new RoundedCorners(extensionMeta);
}

function enable() {
   roundedCorners.enable();
   return Callbacks;
}

function disable() {
   CornerEffect.cancelFramebufferGC();
   if (roundedCorners) {
      roundedCorners.disable();
      roundedCorners.destroy();
      roundedCorners = null;
      // Every window has been unrounded, so free the pooled effects (where they can be freed)
      CornerEffect.drainPools();
   }
}

// Settings dialog button callbacks: let the user click a window to add it to a list
function pickWindow(listKey) {
   if (roundedCorners)
      roundedCorners.pickWindow(listKey);
}

// The Applications section has a single picker button with no "dependency" that adds to whichever
// list is showing. A button that depends on "auto-include", in a section where every row has a
// dependency, isn't drawn after toggling "auto-include" on (python-xapp's SettingsSection hides
// the section's frame mid-animation and the last revealer is left unmapped).
const Callbacks = {
   on_pick_application_window: () => {
      if (roundedCorners && roundedCorners.autoInclude)
         pickWindow("windows-exclusion-list");
      else
         pickWindow("windows-inclusion-list");
   },
   on_pick_border_window: () => pickWindow("border-app-list")
}
