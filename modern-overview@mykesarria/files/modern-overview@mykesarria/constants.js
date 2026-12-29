"use strict";
// Shared constants used by extension-owned Overview modules.
// Native Clutter transitions respect Cinnamon's animation policy and replace
// interrupted property transitions without running a JavaScript frame loop.
var MOTION = {
    overviewEnter: 260,
    overviewExit: 210,
    overviewEmptyEnter: 260,
    overviewEmptyExit: 210,
    // Window handoff is deliberately a little slower than the empty-desktop
    // transition, but is now capped at 300 ms so high-refresh displays feel
    // direct instead of waiting on a visual settle.
    overviewWindowEnter: 300,
    overviewWindowExit: 260,
    // Proportional to the new exit duration; the tint still finishes two
    // display frames after the nominal clone return.
    overviewWindowBackdropExit: 280,
    // Shortened to stay proportional with the reduced exit window.
    overviewWindowBackdropExitDelay: 160,
    // The first mapped frame must not expose a bright wallpaper perimeter.
    overviewWindowBackdropInitialOpacity: 204,
    // Window handoff keeps an opaque wallpaper replacement beneath moving
    // clones, so a maximized/full-screen real window cannot ghost through.
    overviewWindowMove: 280,
    // Chrome reveal delay reduced so the search bar appears sooner relative
    // to the moving clones; the total opening feels more simultaneous.
    overviewChromeDelay: 190,
    overviewChromeEnter: 100,
    viewEnter: 110,
    viewExit: 75,
    windowMove: 230,
    workspace: 160,
    // Workspace gestures should be visually continuous.  The live mouse
    // swipe drives opacity directly from gesture progress, while window DND
    // uses this short crossfade when an edge switch commits.
    workspaceDragFade: 160,
    // Reduced so workspace swipe settle is imperceptible (<120 ms target).
    swipeSettle: 120,
    feedbackIn: 75,
    feedbackOut: 85,
    overviewEnterMode: imports.gi.Clutter.AnimationMode.EASE_OUT_CUBIC,
    // Apps/empty-desktop opening uses EASE_OUT_CUBIC: the animation starts at
    // full speed and decelerates, giving the same "instant response" feel as
    // the native Cinnamon overview toggle instead of EASE_IN_OUT_QUAD which
    // accelerated first and felt sluggish.
    overviewEmptyEnterMode: imports.gi.Clutter.AnimationMode.EASE_OUT_CUBIC,
    overviewExitMode: imports.gi.Clutter.AnimationMode.EASE_IN_OUT_QUAD,
    // Keep the tint behind returning clones through their final approach.
    // The backdrop reaches zero at the 280 ms handoff endpoint.
    overviewWindowExitBackdropMode: imports.gi.Clutter.AnimationMode.EASE_IN_QUAD,
    overviewWindowEnterMode: imports.gi.Clutter.AnimationMode.EASE_IN_OUT_QUAD,
    // Keep a missed refresh from concentrating most of a maximized window's
    // travel in its first visible step.
    overviewWindowTravelMode: imports.gi.Clutter.AnimationMode.EASE_IN_OUT_SINE,
    enterMode: imports.gi.Clutter.AnimationMode.EASE_OUT_CUBIC,
    exitMode: imports.gi.Clutter.AnimationMode.EASE_OUT_QUAD,
    moveMode: imports.gi.Clutter.AnimationMode.EASE_OUT_CUBIC,
    feedbackMode: imports.gi.Clutter.AnimationMode.EASE_OUT_QUAD
};
var ANIMATION_TIME = MOTION.windowMove;
const DOMAIN = 'modern-overview@mykesarria';
let localeBound = false;
// Whether the extension ships a catalog for the user's language. Then its
// translation is final even when it equals the English text ("Downloads" in
// pt_BR); falling back to Cinnamon's catalog there showed "Transferências".
let ownCatalog = false;
var initTranslations = function initTranslations(metadata) {
    const GLib = imports.gi.GLib;
    const userData = GLib.get_home_dir() + '/.local/share';
    const path = metadata && typeof metadata === 'object' && 'path' in metadata &&
        typeof metadata.path === 'string' ? metadata.path :
        userData + '/cinnamon/extensions/' + DOMAIN;
    const bundledLocale = path + '/locale';
    // Spices compiles the source catalogs into the user's shared locale tree.
    const localeDir = GLib.file_test(bundledLocale, GLib.FileTest.EXISTS)
        ? bundledLocale : userData + '/locale';
    imports.gettext.bindtextdomain(DOMAIN, localeDir);
    ownCatalog = false;
    try {
        ownCatalog = (GLib.get_language_names?.() ?? []).some(name => name !== 'C' && name !== 'POSIX' &&
            GLib.file_test(`${localeDir}/${name}/LC_MESSAGES/${DOMAIN}.mo`, GLib.FileTest.EXISTS));
    }
    catch (e) { }
    localeBound = true;
};
var translate = function translate(message) {
    if (!localeBound)
        initTranslations(null);
    const translated = imports.gettext.dgettext(DOMAIN, message);
    // Reuse Cinnamon's translations of shared window/menu vocabulary when a
    // language has no extension catalog. Never change the shell's textdomain.
    return translated !== message || ownCatalog ? translated : imports.gettext.gettext(message);
};
// Completion timers use the shell's wall-clock duration. Actor.ease already
// applies this policy internally, so keep its duration/delay arguments nominal.
var animationTime = function animationTime(duration) {
    return preferences.animations ? Math.ceil(imports.ui.environment.adjustAnimationTime(duration)) : 0;
};
// Web search providers offered in the settings. The query leaves the machine
// only when the user activates the web result.
var SEARCH_ENGINES = {
    google: { name: 'Google', uri: 'https://www.google.com/search?q=' },
    duckduckgo: { name: 'DuckDuckGo', uri: 'https://duckduckgo.com/?q=' },
    bing: { name: 'Bing', uri: 'https://www.bing.com/search?q=' },
    startpage: { name: 'Startpage', uri: 'https://www.startpage.com/do/search?q=' },
    ecosia: { name: 'Ecosia', uri: 'https://www.ecosia.org/search?q=' },
    brave: { name: 'Brave Search', uri: 'https://search.brave.com/search?q=' }
};
var preferences = { animations: true, openingTime: 260, closingTime: 240, openingDelay: 0, emptyOpeningTime: 260, emptyClosingTime: 210, privacy: false, blurLevel: 4, lightweight: false, livePreviews: true, fileSearch: true, webSearch: true, searchEngine: 'google', appUsage: true };
var configure = function configure(settings) {
    const time = (key, fallback, min, max) => {
        const value = settings.getValue(key);
        return typeof value === 'number' && Number.isFinite(value)
            ? Math.round(Math.max(min, Math.min(max, value))) : fallback;
    };
    preferences.animations = settings.getValue('overview-animations') !== false;
    preferences.openingTime = time('overview-opening-time', 260, 100, 600);
    preferences.closingTime = time('overview-closing-time', 240, 100, 600);
    preferences.openingDelay = time('overview-opening-delay', 0, 0, 1000);
    preferences.emptyOpeningTime = time('overview-empty-opening-time', 260, 100, 600);
    preferences.emptyClosingTime = time('overview-empty-closing-time', 210, 100, 600);
    MOTION.overviewEmptyEnter = preferences.emptyOpeningTime;
    MOTION.overviewEmptyExit = preferences.emptyClosingTime;
    preferences.privacy = settings.getValue('overview-privacy') === true;
    preferences.blurLevel = time('overview-blur-level', 4, 1, 10);
    preferences.lightweight = settings.getValue('overview-lightweight') === true;
    preferences.livePreviews = settings.getValue('overview-live-previews') !== false;
    preferences.fileSearch = settings.getValue('search-files') !== false;
    preferences.webSearch = settings.getValue('search-web') !== false;
    preferences.appUsage = settings.getValue('search-app-usage') !== false;
    const engine = settings.getValue('search-engine');
    preferences.searchEngine = typeof engine === 'string' && Object.prototype.hasOwnProperty.call(SEARCH_ENGINES, engine)
        ? engine : 'google';
    MOTION.overviewWindowMove = preferences.openingTime;
    MOTION.overviewWindowExit = preferences.closingTime;
    MOTION.overviewWindowEnter = preferences.openingTime + 20;
    MOTION.overviewWindowBackdropExit = preferences.closingTime + 20;
    MOTION.overviewWindowBackdropExitDelay = Math.round(preferences.closingTime * 160 / 260);
    MOTION.overviewChromeDelay = Math.round(preferences.openingTime * 190 / 280);
};
// Extension-owned actors only; Cinnamon's global animation policy stays intact.
var ease = function ease(actor, params) {
    actor.ease(preferences.animations ? params : { ...params, duration: 0, delay: 0 });
};
var manageMenuAnimations = function manageMenuAnimations(menu) {
    for (const name of ['open', 'close']) {
        const original = menu[name];
        menu[name] = function (animate, onComplete) {
            original.call(this, preferences.animations ? animate : false, onComplete);
        };
    }
};
// Verbose diagnostics are opt-in; errors and warnings bypass this helper.
let debugEnabled = false;
var isDebugEnabled = function isDebugEnabled() {
    return debugEnabled;
};
var setDebugEnabled = function setDebugEnabled(enabled) {
    debugEnabled = enabled;
};
var debugLog = function debugLog(message) {
    if (debugEnabled)
        global.log(message);
};
// Logical pixels to stage pixels for sizes set from JavaScript. St CSS
// lengths and St.Icon sizes already follow the UI scale; actor geometry,
// translations and pointer thresholds set in code do not.
var px = function px(value) {
    return value * Math.max(1, Number(global.ui_scale) || 1);
};
// St only reports accessible_name to ATK: label_actor alone leaves the
// name empty. Mirror the visible label and keep it current when it changes.
var nameFromLabel = function nameFromLabel(widget, label) {
    widget.label_actor = label;
    const sync = () => { widget.accessible_name = label.text || ''; };
    sync();
    label.connect('notify::text', sync);
};
// Speaks a change that does not move key focus, which is what screen readers
// follow. Without one running this is a signal nobody listens to.
var announce = function announce(source, text) {
    if (!text)
        return;
    // ATK before 2.46 has no such signal.
    try {
        source.get_accessible?.()?.emit?.('announcement', text);
    }
    catch (_error) { }
};
