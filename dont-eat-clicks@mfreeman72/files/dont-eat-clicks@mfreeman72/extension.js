// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

// Don't Eat Clicks
//
// Controls what happens to panel clicks while an applet menu is open.
//
//   cinnamon-default  Cinnamon as usual: a click outside the open menu only
//                     closes it, so a second click is needed to open another.
//   single-click      Clicking another applet closes the open menu and lets the
//                     click reach that applet, which opens its own menu.
//   dont-eat-clicks   As single-click, plus moving the mouse onto another
//                     applet switches menus without clicking. The menu stays
//                     open until another applet is reached or it is clicked.
//   hover             No clicking at all: the menu of the applet under the
//                     pointer opens by itself, and closes as soon as the
//                     pointer leaves both the menu and the icon it belongs to.
//
// A "menu" here is whatever the thing under the pointer would open when
// clicked: an applet's own menu, a menu registered for one of its items (a
// window menu bar button, a tray icon), or a menu the applet builds on demand.
// Applets that build menus on demand can expose openMenuForActor(actor,
// animate), returning true once a menu is on its way, and honouring animate
// (false = no opening animation, for menus opened by the pointer alone).
//
// The extension only reads Cinnamon's state and adds one stage event handler;
// it patches no Cinnamon class, signal handler or keybinding.

const Clutter = imports.gi.Clutter;
const GLib = imports.gi.GLib;
const Config = imports.misc.config;
const PopupMenu = imports.ui.popupMenu;
const Settings = imports.ui.settings;

const MODE_CINNAMON = "cinnamon-default";
const MODE_SINGLE_CLICK = "single-click";
const MODE_SWITCH = "dont-eat-clicks";
const MODE_HOVER = "hover";

// The option label used by settings-schema.json.
const SINGLE_CLICK_OPTION = "Single-Click Switch";

// How often the pointer is checked while the extension has something to
// follow, and how often while it has not: a menu holding the grab hides the
// pointer from the panel, so the extension has to look at it often enough to
// take over. The dwell is only there to keep a menu from flickering open while
// the pointer skips over an applet without stopping on it. Times are taken from
// GLib's monotonic clock, which a wall clock change cannot move.
const POLL_FAST_MS = 16;
const POLL_IDLE_MS = 100;
const SWITCH_DWELL_MS = 30;

// Hover mode opens menus by itself, so it waits a little longer before the
// first one appears, and gives the pointer time to travel from an icon into the
// menu it just opened before closing it again.
const HOVER_OPEN_DWELL_MS = 120;
const HOVER_CLOSE_DWELL_MS = 250;

let uuid = "dont-eat-clicks@mfreeman72";

let settings = null;
let bindings = null;
let mode = MODE_CINNAMON;
let panelEditMode = false;

let capturedEventId = 0;
let panelEditModeId = 0;
let pollId = 0;
let pollInterval = 0;

let pendingKey = null;
let pendingSince = 0;
let switching = false;

// The panel actors the extension is holding highlighted (see _updateHover),
// every actor it has ever highlighted (see _clearStaleHover), and the target
// whose menu was just closed by a click in Hover mode.
let hoveredActors = [];
let watchedActors = [];
let dismissedKey = null;

function _resetPending() {
    pendingKey = null;
    pendingSince = 0;
}

// Drops everything that only made sense for the previous state: a half-waited
// switch, a dismissed target, and the highlight the extension was holding.
function _resetState() {
    _resetPending();
    switching = false;
    dismissedKey = null;
    _updateHover(null);
}

// Whether the GObject behind the actor is still there.
function _alive(actor) {
    try {
        return !!actor &&
            !(typeof actor.is_finalized === "function" && actor.is_finalized());
    } catch (e) {
        return false;
    }
}

// The applet whose actor is `actor` or one of its ancestors, if any.
function _appletForActor(actor) {
    while (actor) {
        if (actor._applet)
            return actor._applet;
        actor = actor.get_parent();
    }
    return null;
}

function _actorAt(x, y) {
    return global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
}

// Every menu the applet registered, whichever manager holds it: applets keep
// their managers in different properties (menuManager, _menuManager,
// overflowMenuManager, ...), so managers are found by their _menus array.
// There is no stock registry to ask instead - a menu is only reachable from its
// manager or from the applet - and the applet properties are the only way to
// find the menus of an applet the extension does not know.
function _appletMenus(applet) {
    const menus = [];
    const add = menu => {
        if (menu instanceof PopupMenu.PopupMenu && menus.indexOf(menu) === -1)
            menus.push(menu);
    };

    let keys;
    try {
        keys = Object.keys(applet);
    } catch (e) {
        return menus;
    }

    for (const key of keys) {
        // One guard for the whole property: a property of a wrapper that is
        // going away can throw at any read.
        try {
            const value = applet[key];

            if (!value)
                continue;

            if (value instanceof PopupMenu.PopupMenu) {
                add(value);
            } else if (Array.isArray(value._menus)) {
                // A PopupMenuManager, or an applet's own list of menus.
                value._menus.forEach(add);
            } else if (Array.isArray(value)) {
                value.forEach(add);
            } else {
                // Some applets keep their menu on a helper object (weather has
                // it on this.ui). Only an applet-level menu counts here, so a
                // helper's per-item menus are left alone.
                for (const prop of ['menu', '_menu']) {
                    const nested = value[prop];
                    if (nested instanceof PopupMenu.PopupMenu && nested.sourceActor === applet.actor)
                        add(nested);
                }
            }
        } catch (e) { /* the applet may be going away */ }
    }

    return menus;
}

// What a click on `actor` would open: a menu the applet builds on demand, a
// menu registered for the item under the pointer or one of its parents, or the
// applet's own menu.
function _menuTargetFor(applet, actor) {
    if (!applet || !actor)
        return null;

    // An applet that builds menus on demand decides what its items show; the
    // menu it may still hold from its last opening is stale.
    if (typeof applet.openMenuForActor === "function")
        return { applet, actor, menu: null, onDemand: true };

    if (!applet.actor)
        return null;

    const menus = _appletMenus(applet).filter(menu => menu !== applet._applet_context_menu);

    for (let current = actor; current; current = current.get_parent()) {
        const menu = menus.find(candidate => candidate.sourceActor === current);
        if (menu)
            return { applet, actor, menu };

        if (current === applet.actor)
            break;
    }

    const own = menus.find(menu => menu.sourceActor === applet.actor);
    return own ? { applet, actor, menu: own } : null;
}

// A key that stays the same while the pointer moves around one target, so the
// dwell is not restarted by every pixel of movement.
function _targetKey(target) {
    if (!target)
        return null;

    if (target.menu)
        return target.menu;

    // The item the applet acts on: a tray icon, a menu bar button, ...
    for (let actor = target.actor; actor && actor !== target.applet.actor; actor = actor.get_parent()) {
        if (actor._delegate)
            return actor._delegate;
    }

    return target.applet;
}

// Whether the pointer is on the thing that owns the open menu, in which case
// the applet closes it the usual way.
function _isCurrentMenuSource(current, actor) {
    const source = current && current.menu ? current.menu.sourceActor : null;

    if (!source || !actor || !_alive(source))
        return false;

    try {
        return source === actor || source.contains(actor);
    } catch (e) {
        return false;
    }
}

// Whether the pointer is on a menu that is open, a submenu included: the menu
// the pointer is inside belongs to the current state, whatever its source.
function _pointerInMenu(actor) {
    if (!actor)
        return false;

    for (const menu of global.menuStack || []) {
        if (!menu || !menu.isOpen || !_alive(menu.actor))
            continue;

        if (menu.actor === actor || menu.actor.contains(actor))
            return true;
    }

    return false;
}

function _isAppletBox(actor) {
    try {
        return typeof actor.has_style_class_name === "function" &&
            actor.has_style_class_name("applet-box");
    } catch (e) {
        return false;
    }
}

// The actor under the pointer and its ancestors, the way Cinnamon marks the
// panel hovered when no menu holds the grab, up to the applet's box: the theme
// highlights the box (.applet-box:hover), so the icon and label inside it are
// not enough. Actors whose applet draws the highlight itself (a tray icon
// keeping its button lit while its menu is open) stop tracking hover, and are
// left out.
function _hoverChain(actor, applet) {
    const chain = [];

    for (let current = actor; current; current = current.get_parent()) {
        if (current.track_hover !== false && typeof current.add_style_pseudo_class === "function")
            chain.push(current);

        if (applet ? current === applet.actor : _isAppletBox(current))
            break;
    }

    return chain;
}

function _releaseHover(actor) {
    try {
        if (!_alive(actor))
            return;

        // Clear St's own hover state as well as the pseudo class: a later
        // sync_hover() would otherwise find the pointer still recorded on this
        // actor and light it up again.
        if (actor.hover)
            actor.hover = false;

        actor.remove_style_pseudo_class("hover");
    } catch (e) { /* the actor may be going away */ }
}

function _isHovered(actor) {
    try {
        return !!actor.hover ||
            (typeof actor.has_style_pseudo_class === "function" &&
                actor.has_style_pseudo_class("hover"));
    } catch (e) {
        return false;
    }
}

// Whether the pointer is inside the actor's area. Clutter's own pick cannot be
// used here: it only reports reactive actors, so a non-reactive actor under the
// pointer (a label inside a box) would look unpointed-at.
function _actorHasPoint(actor, x, y) {
    try {
        const [ax, ay] = actor.get_transformed_position();
        const [aw, ah] = actor.get_transformed_size();
        return x >= ax && x <= ax + aw && y >= ay && y <= ay + ah;
    } catch (e) {
        return false;
    }
}

// Whether the applet keeps this actor highlighted itself (a tray icon whose
// menu is open, for one). Its highlight is the applet's to clear, not ours.
// Only call this for a live actor: reading a property of a disposed one makes
// GJS log a critical warning.
function _keepsOwnHighlight(actor) {
    try {
        return actor.track_hover === false || !!actor._menuHighlight;
    } catch (e) {
        return true;
    }
}

// A menu holds the panel's input grab, so the applet under the pointer never
// sees the pointer leave - and St keeps the pointer recorded on it. When the
// grab ends, an applet calling sync_hover() (the tray applet does whenever one
// of its icons closes its own menu) hands the hover back from that stale
// record, and the item stays lit with the mouse nowhere near it. Keep every
// actor the extension has highlighted, and take the highlight away again as
// soon as the pointer is not on it.
function _clearStaleHover() {
    if (!watchedActors.length)
        return;

    const [x, y] = global.get_pointer();

    for (let i = watchedActors.length - 1; i >= 0; i--) {
        const actor = watchedActors[i];

        if (!_alive(actor)) {
            watchedActors.splice(i, 1);
            continue;
        }

        if (_keepsOwnHighlight(actor))
            continue;

        if (_isHovered(actor) && !_actorHasPoint(actor, x, y))
            _releaseHover(actor);
    }
}

// While a menu has the pointer grab the panel gets no enter and leave events,
// so the applet under the pointer loses its highlight as soon as its menu
// opens - it looks as if the mouse were still on whichever applet it came from.
// Hold the highlight on the applet under the pointer, and take it away again
// when the pointer moves on.
//
// The highlight is left alone in two cases, because taking it away there made
// an applet blink (the tray applet opened its menu and the held highlight
// vanished for a moment):
//   - the applet now holds the highlight itself, as it does while one of its
//     icons has a menu open: the pseudo class belongs to the applet from then
//     on, and it clears it when the menu closes;
//   - the pointer is still on the actor, so the panel shows it hovered anyway:
//     releasing it would clear St's own pointer record and leave the actor dark
//     until the pointer moved.
// A highlighted actor is still repaired by _clearStaleHover once the pointer is
// away from it.
function _updateHover(actor, applet) {
    const chain = actor ? _hoverChain(actor, applet) : [];
    const [x, y] = global.get_pointer();

    for (const previous of hoveredActors) {
        // An applet can destroy and rebuild the actors of its panel item
        // (the Global Menu applet does when its menus change). Drop the old
        // actors without touching them: any access to a disposed actor makes
        // GJS log a critical warning.
        if (!_alive(previous) || chain.indexOf(previous) !== -1)
            continue;

        if (_keepsOwnHighlight(previous))
            continue;

        if (_actorHasPoint(previous, x, y))
            continue;

        _releaseHover(previous);
    }

    hoveredActors = chain;

    for (const current of chain) {
        if (watchedActors.indexOf(current) === -1)
            watchedActors.push(current);

        try {
            if (current.has_style_pseudo_class && current.has_style_pseudo_class("hover"))
                continue;
            current.add_style_pseudo_class("hover");
        } catch (e) { /* the actor may be going away */ }
    }
}

// The applet menu that is currently open, if any. Submenus are skipped: their
// source is a menu item, not the applet, so the top level menu they belong to
// is found instead.
function _findOpenAppletMenu() {
    const stack = global.menuStack || [];

    for (let i = stack.length - 1; i >= 0; i--) {
        const menu = stack[i];

        if (!menu || !menu.isOpen || !menu.sourceActor || !_alive(menu.sourceActor))
            continue;

        const applet = _appletForActor(menu.sourceActor);
        if (!applet || menu === applet._applet_context_menu)
            continue;

        return { applet, menu };
    }

    return null;
}

// Closes a menu along with any submenus it opened.
function _closeMenuTree(menu) {
    if (!menu || !_alive(menu.actor))
        return;

    for (const child of (menu._childMenus || []).slice())
        _closeMenuTree(child);

    if (menu.isOpen)
        menu.close(false);
}

// A menu taking the panel's modal grab blocks enter and motion events, so the
// button the pointer moved onto does not know it is hovered and would ignore
// the click that follows. Refresh the hover of the chain being clicked, the way
// Cinnamon does when a menu closes.
function _syncHover(applet, actor) {
    for (let current = actor; current; current = current.get_parent()) {
        try {
            if (current.track_hover && typeof current.sync_hover === "function")
                current.sync_hover();
        } catch (e) { /* the actor may be going away */ }

        if (current === applet.actor)
            break;
    }
}

// Opens the target's menu, replacing `current` when one is open. Animated when
// a click asked for it; menus that appear because the pointer arrived do so at
// once, the way Cinnamon's own menus do when they are switched rather than
// opened.
function _switchToTarget(target, current, animate) {
    if (!target || switching)
        return false;

    switching = true;
    try {
        if (target.onDemand) {
            // The applet knows whether this item has a menu at all, and its
            // menu may only exist once it has been asked for.
            if (!target.applet.openMenuForActor(target.actor, animate))
                return false;

            if (current)
                _closeMenuTree(current.menu);

            return true;
        }

        if (!target.menu || target.menu.isOpen)
            return false;

        if (current)
            _closeMenuTree(current.menu);

        if (target.applet._applet_tooltip)
            target.applet._applet_tooltip.hide();

        target.menu.open(animate !== false);
        return true;
    } finally {
        switching = false;
    }
}

// Runs `action` once the pointer has stayed on the same target for `dwellMs`.
function _dwell(key, dwellMs, action) {
    const now = GLib.get_monotonic_time() / 1000;

    if (key !== pendingKey) {
        pendingKey = key;
        pendingSince = now;
        return;
    }

    if (now - pendingSince < dwellMs)
        return;

    _resetPending();
    action();
}

// The stage handler and the poll are only worth their cost while the
// extension has something to do: in Cinnamon Default mode it must not change
// anything, so nothing is connected and no timer runs.
function _setActive(active) {
    if (active === (capturedEventId !== 0))
        return;

    global.log(`[${uuid}] ${active ? "watching the pointer" : "inactive"}`);

    if (!active) {
        global.stage.disconnect(capturedEventId);
        capturedEventId = 0;

        if (pollId !== 0) {
            GLib.source_remove(pollId);
            pollId = 0;
        }

        pollInterval = 0;
        return;
    }

    capturedEventId = global.stage.connect("captured-event", _onCapturedEvent);

    pollInterval = POLL_FAST_MS;
    pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, pollInterval, _pollHover);
}

// A left click on a panel applet while another panel menu is open. The open
// menu's manager would swallow this press to close its menu; instead the click
// is given to the applet, which opens its menu (or does whatever it does).
function _handleClick(event) {
    if (mode === MODE_CINNAMON || switching || panelEditMode)
        return Clutter.EVENT_PROPAGATE;
    if (event.type() !== Clutter.EventType.BUTTON_PRESS)
        return Clutter.EVENT_PROPAGATE;
    if (event.get_button() !== Clutter.BUTTON_PRIMARY)
        return Clutter.EVENT_PROPAGATE;

    const current = _findOpenAppletMenu();
    if (!current)
        return Clutter.EVENT_PROPAGATE;

    const [x, y] = event.get_coords();
    const actor = _actorAt(x, y);
    const applet = _appletForActor(actor);

    if (mode === MODE_HOVER) {
        // Menus come and go with the pointer here. A click closes what is open
        // and must not bring the menu of the icon under the pointer straight
        // back, so that icon is left alone until the pointer moves away.
        dismissedKey = _targetKey(applet ? _menuTargetFor(applet, actor) : null);
        _resetPending();
        return Clutter.EVENT_PROPAGATE;
    }

    if (!applet)
        return Clutter.EVENT_PROPAGATE;

    // The open menu's own button: let the applet close it, as usual.
    if (_isCurrentMenuSource(current, actor))
        return Clutter.EVENT_PROPAGATE;

    const target = _menuTargetFor(applet, actor);

    if (target && target.onDemand) {
        return _switchToTarget(target, current, true)
            ? Clutter.EVENT_STOP
            : Clutter.EVENT_PROPAGATE;
    }

    switching = true;
    try {
        _closeMenuTree(current.menu);
    } finally {
        switching = false;
    }

    _syncHover(applet, actor);

    return Clutter.EVENT_PROPAGATE;
}

function _onCapturedEvent(actor, event) {
    try {
        return _handleClick(event);
    } catch (e) {
        global.logError(`[${uuid}] Failed to handle panel click: ${e}`);
        return Clutter.EVENT_PROPAGATE;
    }
}

// Moving the mouse onto another panel applet, item or tray icon while a menu is
// open, anywhere on any panel. In Don't Eat Clicks mode the menu is left alone
// when the pointer is over the panel itself, over a menu, or off the panel. In
// Hover mode the menu follows the pointer: it is replaced or closed as soon as
// the pointer is no longer on it or on the icon it belongs to.
//
// Returns whether the extension still has something to follow, which decides
// how often the next check runs.
function _pollHoverOnce() {
    if (switching || panelEditMode) {
        _resetPending();
        _updateHover(null);
        return false;
    }

    _clearStaleHover();

    const current = _findOpenAppletMenu();

    // With no applet menu open the panel still gets ordinary enter and leave
    // events, so Cinnamon highlights what is under the pointer by itself and
    // Hover mode is the only mode that has anything to do here.
    if (!current && mode !== MODE_HOVER) {
        _resetState();
        return false;
    }

    const [x, y] = global.get_pointer();
    const actor = _actorAt(x, y);
    const applet = _appletForActor(actor);
    const inMenu = _pointerInMenu(actor);

    // A menu has the grab, so the panel is not told where the pointer is: hold
    // the highlight of the applet under it, unless the pointer is in a menu.
    _updateHover(applet && !inMenu ? actor : null, applet);

    if (!current) {
        // Hover mode, nothing open yet: open what the pointer rests on.
        const target = applet ? _menuTargetFor(applet, actor) : null;
        const key = _targetKey(target);

        if (key !== dismissedKey)
            dismissedKey = null;

        if (!target || key === dismissedKey) {
            _resetPending();
            return true;
        }

        _dwell(key, HOVER_OPEN_DWELL_MS, () => {
            if (!_switchToTarget(target, null, false))
                dismissedKey = key;
        });
        return true;
    }

    if (mode !== MODE_SWITCH && mode !== MODE_HOVER) {
        _resetPending();
        return true;
    }

    if (inMenu || _isCurrentMenuSource(current, actor)) {
        _resetPending();
        return true;
    }

    const target = applet ? _menuTargetFor(applet, actor) : null;

    if (target && target.menu !== current.menu) {
        _dwell(_targetKey(target), SWITCH_DWELL_MS, () => {
            if (!_switchToTarget(target, current, false) && mode === MODE_HOVER)
                _closeMenuTree(current.menu);
        });
        return true;
    }

    // Nothing to open where the pointer is.
    if (mode !== MODE_HOVER) {
        _resetPending();
        return true;
    }

    _dwell("close", HOVER_CLOSE_DWELL_MS, () => {
        _closeMenuTree(current.menu);
    });
    return true;
}

function _pollHover() {
    let active = false;

    try {
        active = _pollHoverOnce();
    } catch (e) {
        global.logError(`[${uuid}] Failed to follow the pointer: ${e}`);
    }

    const interval = active ? POLL_FAST_MS : POLL_IDLE_MS;
    if (interval === pollInterval)
        return GLib.SOURCE_CONTINUE;

    // The tick follows the work: it is fast only while there is something to
    // follow. A timeout's interval cannot be changed, so the source is replaced
    // here (not re-created on every tick) and pollId always holds the live one,
    // which disable() then removes.
    pollInterval = interval;
    pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, interval, _pollHover);
    return GLib.SOURCE_REMOVE;
}

// Cinnamon 6.8 and later switch menus on a single click by themselves, so the
// extension's Single-Click Switch mode does the same as Cinnamon Default there.
function _hasNativeSingleClick() {
    const parts = String(Config.PACKAGE_VERSION || "").split(".");
    const major = parseInt(parts[0], 10) || 0;
    const minor = parseInt(parts[1], 10) || 0;
    return major > 6 || (major === 6 && minor >= 8);
}

// The settings window builds its dropdown from the options stored in the
// settings file, so the options are changed through the settings API.
// Single-Click Switch is removed on Cinnamon 6.8 and later, and put back after
// Cinnamon Default on older versions (for example after a downgrade).
function _syncClickOptions() {
    const options = settings.getOptions("click-mode");
    if (!options)
        return;

    const native = _hasNativeSingleClick();
    const labels = Object.keys(options);
    const hasSingleClick = labels.some(label => options[label] === MODE_SINGLE_CLICK);

    if (native && !hasSingleClick)
        return;
    if (!native && hasSingleClick)
        return;

    const changed = {};
    for (const label of labels) {
        if (options[label] === MODE_SINGLE_CLICK)
            continue;

        changed[label] = options[label];
        if (!native && options[label] === MODE_CINNAMON)
            changed[SINGLE_CLICK_OPTION] = MODE_SINGLE_CLICK;
    }

    if (!native && !Object.values(changed).includes(MODE_SINGLE_CLICK))
        changed[SINGLE_CLICK_OPTION] = MODE_SINGLE_CLICK;

    settings.setOptions("click-mode", changed);
}

function _validMode(value) {
    switch (value) {
        case MODE_SINGLE_CLICK:
            // On Cinnamon 6.8 and later Cinnamon Default already switches menus
            // on a single click.
            return _hasNativeSingleClick() ? MODE_CINNAMON : MODE_SINGLE_CLICK;
        case MODE_SWITCH:
        case MODE_HOVER:
            return value;
        default:
            return MODE_CINNAMON;
    }
}

function _onClickModeChanged() {
    // A settings window opened before the option was removed still lists
    // Single-Click Switch. If it saves that value, put the value back to
    // Cinnamon Default and remove the option again. The window picks up the new
    // value from the settings file; its list changes when it is opened again.
    if (bindings && bindings.clickMode === MODE_SINGLE_CLICK && _hasNativeSingleClick())
        settings.setValue("click-mode", MODE_CINNAMON);

    _syncClickOptions();

    mode = _validMode(bindings ? bindings.clickMode : null);
    _resetState();
    _setActive(mode !== MODE_CINNAMON);
}

function _onPanelEditModeChanged() {
    panelEditMode = global.settings.get_boolean("panel-edit-mode");

    if (panelEditMode)
        _resetState();
}

function init(metadata) {
    uuid = metadata.uuid;
}

function enable() {
    bindings = {};
    settings = new Settings.ExtensionSettings(bindings, uuid);

    panelEditMode = global.settings.get_boolean("panel-edit-mode");
    panelEditModeId = global.settings.connect("changed::panel-edit-mode", _onPanelEditModeChanged);

    settings.bind("click-mode", "clickMode", _onClickModeChanged);

    // bind() only records the callback, so the current value is applied here;
    // that sets the mode and, unless it is Cinnamon Default, starts the stage
    // handler and the poll.
    _resetState();
    _onClickModeChanged();
}

function disable() {
    _setActive(false);

    if (panelEditModeId !== 0) {
        global.settings.disconnect(panelEditModeId);
        panelEditModeId = 0;
    }

    // Unloading puts the panel back the way it was: the held highlight goes
    // with it, even under the pointer, because no tick will repair it again.
    for (const actor of hoveredActors)
        _releaseHover(actor);

    _resetState();
    watchedActors = [];

    if (settings) {
        settings.finalize();
        settings = null;
    }

    bindings = null;
    mode = MODE_CINNAMON;
    panelEditMode = false;
    pollInterval = 0;
}
