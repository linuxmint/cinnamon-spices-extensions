// SPDX-License-Identifier: GPL-2.0-or-later
const { St, Clutter, Cinnamon, Meta, GLib, Pango } = imports.gi;
const Gettext = imports.gettext;
const Main = imports.ui.main;
const Mainloop = imports.mainloop;
const Settings = imports.ui.settings;
const PopupMenu = imports.ui.popupMenu;
const Util = imports.misc.util;
const AppletManager = imports.ui.appletManager;
const Tooltips = imports.ui.tooltips;
const UUID = 'enhanced-panel@nowhereman8682';
let instance = null;
// Use Cinnamon's per-extension translation domain; untranslated strings remain English.
function init() {
    Gettext.bindtextdomain(UUID, GLib.get_home_dir() + '/.local/share/locale');
}
function _(message) {
    return Gettext.dgettext(UUID, message);
}
function legacyEnabled() {
    return global.settings.get_strv('enabled-extensions').some(value => value.replace(/^!+/, '') === 'enhanced-panel@local');
}
function clamp(v, min, max, fallback) {
    v = Number(v);
    return Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;
}
function buttonBackground(style, active, hover, highlight, inactiveOpacity, hoverOpacity, activeOpacity) {
    let lit = hover && highlight;
    let rgb = active ? (lit ? '72,116,119' : '52,91,94') : (lit ? '81,89,96' : '53,58,64');
    let opacity = hover ? clamp(hoverOpacity, 0, 100, 100) : active ? clamp(activeOpacity, 0, 100, 100) : clamp(inactiveOpacity, 0, 100, 100);
    if (style === 'minimal' && !active)
        opacity *= lit ? 0.35 : 0;
    return 'rgba(' + rgb + ',' + opacity / 100 + ')';
}
function equal(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
}
// Logical geometry: fixed non-overlapping content cells; decorative flares
// extend outside each cell. The paint order never affects input allocation.
function folderGeometry(cell, height, scale, shoulder, vertical, gap) {
    let spacing = Math.min(Math.max(0, cell - 1), clamp(gap, 0, 12, 4) * scale);
    let body = Math.max(1, cell - spacing);
    let s = Math.max(0, Math.min(clamp(shoulder, 6, 26, 14) * scale, (body - 1) / 2));
    let v = Math.min(Math.max(0, height - 2), clamp(vertical, 0, 24, 8) * scale);
    return { s, v, body, spacing, w: body + 2 * s, h: height };
}
function folderPath(cr, g, x = 0, y = 0) {
    let { s, v, w, h } = g, q = (h - v) / 2;
    // Two quadratic Beziers per side, expressed as cubic Cairo curves.
    // At the join the tangent is vertical; the optional straight section
    // connects the two tangencies without changing the direction.
    cr.moveTo(x, y + h);
    cr.curveTo(x + 2 * s / 3, y + h, x + s, y + h - q / 3, x + s, y + h - q);
    cr.lineTo(x + s, y + q);
    cr.curveTo(x + s, y + q / 3, x + 4 * s / 3, y, x + 2 * s, y);
    cr.lineTo(x + w - 2 * s, y);
    cr.curveTo(x + w - 4 * s / 3, y, x + w - s, y + q / 3, x + w - s, y + q);
    cr.lineTo(x + w - s, y + h - q);
    cr.curveTo(x + w - s, y + h - q / 3, x + w - 2 * s / 3, y + h, x + w, y + h);
    cr.closePath();
}
function folderColor(value, fallback) {
    let str = String(value), m = str.match(/^#([0-9a-f]{6})$/i);
    if (m)
        return [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16) / 255).concat(1);
    m = str.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/);
    if (m)
        return [1, 2, 3].map(i => clamp(m[i], 0, 255, 0) / 255).concat(clamp(m[4] === undefined ? 1 : m[4], 0, 1, 1));
    return fallback.slice();
}
function folderHeight(base, scale, dynamic, active, recent, rise, reduction) {
    if (!dynamic)
        return base;
    return active ? base + clamp(rise, 0, 8, 2) * scale : recent ? base : Math.max(20 * scale, base - clamp(reduction, 0, 8, 3) * scale);
}
// Offset the whole group without changing stable window order or content alignment.
function groupOffset(available, occupied, alignment) {
    const free = Math.max(0, available - occupied);
    return alignment === 'right' ? free : alignment === 'center' ? Math.floor(free / 2) : 0;
}
function contentAlign(value) {
    return value === 'center' ? St.Align.MIDDLE : value === 'right' ? St.Align.END : St.Align.START;
}
function folderRank(ids, mru, enabled) {
    if (!enabled)
        return ids.slice();
    return ids.slice().sort((a, b) => mru.indexOf(a) - mru.indexOf(b));
}
// Keep native applet definitions and configuration intact. Cinnamon can
// delete applet configuration when an instance is removed from settings.
function compatiblePanelId() {
    const panels = global.settings.get_strv('panels-enabled');
    const match = panels.length === 1 && /^(\d+):0:bottom$/.exec(panels[0]);
    if (Main.layoutManager.monitors.length !== 1 || !match ||
        !equal(global.settings.get_strv('panels-autohide'), [match[1] + ':false']))
        return null;
    return Number(match[1]);
}
function tasklistDefinitions(panelId) {
    return global.settings.get_strv('enabled-applets').map(entry => entry.split(':'))
        .filter(parts => parts[0] === 'panel' + panelId &&
        ['window-list@cinnamon.org', 'grouped-window-list@cinnamon.org'].includes(parts[3]) && /^\d+$/.test(parts[4] || ''));
}
function safely(action) {
    try {
        action();
    }
    catch (error) {
        global.logError(error);
    }
}
// A single instance owns the chrome actors, native visibility changes and
// signal/source IDs. Never remove native applets from persistent settings.
class Taskbar {
    constructor() {
        this.timer = 0;
        this.bar = null;
        this.reserve = null;
        this.settings = null;
        this.items = [];
        this.signature = '';
        this.geometry = '';
        this.menu = null;
        this.manager = null;
        this.frame = null;
        this.rail = null;
        this.reserving = true;
        this.lowerItem = null;
        this.lowerMenu = null;
        this.folderLayer = null;
        this.folderControls = null;
        this.folderItems = [];
        this.mru = [];
        this.focusSignal = 0;
        this.editSignal = 0;
        this.focusRefresh = 0;
        this.editResume = 0;
        this.nativeActors = new Set();
        this.launcherStrips = new Map();
        this.stopped = false;
    }
    start() {
        if (legacyEnabled())
            throw Error(_('Disable the old Enhanced Cinnamon Panel extension first'));
        if (GLib.getenv('XDG_SESSION_TYPE') !== 'x11')
            throw Error(_('This release supports X11 sessions only'));
        if (compatiblePanelId() === null)
            throw Error(_('Requires one always-visible bottom panel on one monitor'));
        if (typeof AppletManager.getAppletDefinition !== 'function' ||
            !Main.layoutManager._chrome || typeof Main.layoutManager._chrome.modifyActorParams !== 'function')
            throw Error(_('Required Cinnamon panel interfaces unavailable'));
        this.settings = new Settings.ExtensionSettings(this, UUID);
        this.settings.bind('upper-height', 'upperHeight');
        this.settings.bind('show-titles', 'showTitles');
        this.settings.bind('all-workspaces', 'allWorkspaces');
        for (let [key, prop] of Object.entries({
            'visibility': 'visibility',
            'appearance': 'appearance',
            'custom-geometry': 'customGeometry',
            'spacing': 'spacing',
            'radius': 'radius',
            'elevation': 'elevation',
            'button-width': 'buttonWidth',
            'rail-opacity': 'railOpacity',
            'icon-size': 'iconSize',
            'font-size': 'fontSize',
            'content-alignment': 'contentAlignment',
            'group-alignment': 'groupAlignment',
            'allow-overlap': 'allowOverlap',
            'overlap-depth': 'overlapDepth',
            'button-shadows': 'buttonShadows',
            'inactive-opacity': 'inactiveOpacity',
            'hover-opacity': 'hoverOpacity',
            'active-opacity': 'activeOpacity',
            'hover-highlight': 'hoverHighlight',
        }))
            this.settings.bind(key, prop);
        for (let [key, prop] of Object.entries({
            'folder-shoulder': 'folderShoulder',
            'folder-vertical': 'folderVertical',
            'folder-gap': 'folderGap',
            'folder-border': 'folderBorder',
            'folder-inactive': 'folderInactive',
            'folder-active': 'folderActive',
            'folder-text': 'folderText',
            'folder-outline': 'folderOutline',
            'folder-shadows': 'folderShadows',
            'folder-stacking': 'folderStacking',
            'folder-bold': 'folderBold',
            'folder-dynamic': 'folderDynamic',
            'folder-rise': 'folderRise',
            'folder-reduction': 'folderReduction',
            'folder-recent': 'folderRecent',
        }))
            this.settings.bind(key, prop);
        this.editSignal = global.settings.connect('changed::panel-edit-mode', () => {
            try {
                this.syncEditMode();
            } catch (error) {
                this.stop();
                global.logError(error);
            }
        });
        if (!global.settings.get_boolean('panel-edit-mode'))
            this.startRuntime();
    }
    syncEditMode() {
        if (this.stopped)
            return;
        if (global.settings.get_boolean('panel-edit-mode')) {
            this.cancelSource('editResume');
            this.suspendRuntime();
        } else if (!this.frame && !this.editResume) {
            // Let Cinnamon finish its own edit-mode handlers before rebuilding.
            this.editResume = Mainloop.idle_add(() => {
                this.editResume = 0;
                if (!this.stopped && !global.settings.get_boolean('panel-edit-mode')) {
                    try { this.startRuntime(); }
                    catch (error) { this.stop(); global.logError(error); }
                }
                return false;
            });
        }
    }
    startRuntime() {
        if (this.stopped || this.frame || global.settings.get_boolean('panel-edit-mode'))
            return;
        this.reserving = true;
        // The invisible reservation changes workspace struts only. The
        // visual frame and individual buttons manage their input separately.
        this.reserve = new St.Widget({ name: 'enhanced-panel-reservation', reactive: false, opacity: 0 });
        Main.layoutManager.addChrome(this.reserve, { affectsStruts: true, affectsInputRegion: false, visibleInFullscreen: false });
        this.frame = new St.Widget({ name: 'enhanced-panel-frame', layout_manager: new Clutter.FixedLayout(), reactive: false });
        this.rail = new St.Widget({ reactive: false });
        this.bar = new St.BoxLayout({ name: 'enhanced-panel-taskbar', style_class: 'enhanced-panel-taskbar', reactive: false });
        this.folderLayer = new St.Widget({ layout_manager: new Clutter.FixedLayout(), reactive: false });
        this.folderControls = new St.Widget({ layout_manager: new Clutter.FixedLayout(), reactive: false });
        this.frame.add_child(this.rail);
        this.frame.add_child(this.folderLayer);
        this.frame.add_child(this.bar);
        this.frame.add_child(this.folderControls);
        this.focusSignal = global.display.connect('notify::focus-window', () => {
            this.rememberFocus();
            this.queueFocusRefresh();
        });
        Main.layoutManager.addChrome(this.frame, { affectsStruts: false, affectsInputRegion: false, visibleInFullscreen: false });
        this.workspace = null;
        this.stageSignal = global.stage.connect('captured-event', (_stage, event) => {
            if (!this.menu || !this.menu.isOpen)
                return Clutter.EVENT_PROPAGATE;
            if (event.type() === Clutter.EventType.BUTTON_PRESS) {
                let actor = event.get_source();
                while (actor) {
                    if (actor === this.menu.actor)
                        return Clutter.EVENT_PROPAGATE;
                    actor = actor.get_parent();
                }
                this.closeMenu();
            }
            else if (event.type() === Clutter.EventType.KEY_PRESS && event.get_key_symbol() === Clutter.KEY_Escape) {
                this.closeMenu();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this.tick();
        this.timer = Mainloop.timeout_add(350, () => {
            try {
                this.tick();
                return true;
            }
            catch (e) {
                this.timer = 0;
                this.stop();
                global.logError(e);
                return false;
            }
        });
    }
    tick() {
        if (this.stopped || !this.frame || global.settings.get_boolean('panel-edit-mode'))
            return;
        let layout = Main.layoutManager;
        const panelId = compatiblePanelId();
        if (panelId === null || legacyEnabled()) {
            this.removeLowerMenu();
            this.hideRows();
            return;
        }
        // getPanel takes monitor index and position (1 = bottom), not panel ID.
        let panel = Main.panelManager.getPanel(0, 1);
        if (!panel || !panel.actor || Number(panel.panelId) !== panelId) {
            this.removeLowerMenu();
            this.hideRows();
            return;
        }
        this.ensureLowerMenu(panel);
        let m = layout.monitors[0];
        let lower = Math.round(panel.actor.height);
        if (lower < 1) {
            this.hideRows();
            return;
        }
        let scale = global.ui_scale;
        let upper = clamp(this.upperHeight, 24, 48, 28) * scale;
        let ws = global.workspace_manager.get_active_workspace();
        if (this.workspace !== ws) {
            this.closeMenu();
            this.workspace = ws;
        }
        let pool = ws.list_windows();
        if (this.allWorkspaces) {
            pool = [];
            for (let i = 0; i < global.workspace_manager.n_workspaces; i++)
                pool.push(...global.workspace_manager.get_workspace_by_index(i).list_windows());
        }
        let wins = Array.from(new Set(pool)).filter(w => Main.isInteresting(w) && !w.is_skip_taskbar() && (this.allWorkspaces || w.is_on_all_workspaces() || w.get_workspace() === ws));
        wins.sort((a, b) => a.get_stable_sequence() - b.get_stable_sequence());
        if (this.visibility !== 'always' && !wins.length) {
            this.hideRows();
            return;
        }
        let style = ['classic', 'raised', 'floating', 'minimal', 'manila'].includes(this.appearance) ? this.appearance : 'raised';
        let preset = { classic: [1, 0, 0], raised: [5, 5, 6], floating: [7, 8, 0], minimal: [4, 3, 0], manila: [0, 0, 6] }[style];
        let gap = this.customGeometry ? clamp(this.spacing, 0, 10, 5) : preset[0], radius = this.customGeometry ? clamp(this.radius, 0, 12, 5) : preset[1];
        let rise = (style === 'raised' || style === 'manila') ? (this.customGeometry ? clamp(this.elevation, 0, 12, 6) : preset[2]) * scale : 0;
        let overlap = (style === 'raised' || style === 'manila') && this.allowOverlap ? Math.min(upper - 8 * scale, clamp(this.overlapDepth, 0, 16, 8) * scale) : 0;
        let reserved = upper - overlap;
        let railTop = overlap > 0 ? overlap : rise;
        let opacity = clamp(this.railOpacity, 0, 100, 95) / 100;
        let geo = [m.x, m.y, m.width, m.height, lower, upper, style, gap, radius, rise, opacity, overlap].join(':');
        if (geo !== this.geometry) {
            this.geometry = geo;
            this.reserve.set_position(m.x, m.y + m.height - lower - reserved);
            this.reserve.set_size(m.width, lower + reserved);
            this.frame.set_position(m.x, m.y + m.height - lower - upper);
            this.frame.set_size(m.width, upper);
            this.bar.set_position(0, 0);
            this.bar.set_size(m.width, upper);
            this.folderLayer.set_position(0, 0);
            this.folderLayer.set_size(m.width, upper);
            this.folderControls.set_position(0, 0);
            this.folderControls.set_size(m.width, upper);
            this.bar.set_style('spacing: ' + gap + 'px;');
            this.rail.set_position(0, railTop);
            this.rail.set_size(m.width, upper - railTop);
            this.rail.set_style('background-color: rgba(35,39,42,' + opacity + ');');
            if (style === 'floating' || style === 'minimal')
                this.rail.hide();
            else
                this.rail.show();
            this.signature = '';
        }
        // The context menu is created BEFORE the native panel actor in panel.js.
        // Anchor below both, not merely below the panel. Never raise the taskbar.
        let siblings = Main.uiGroup.get_children();
        let anchors = [panel.actor, panel._context_menu && panel._context_menu.actor].filter(a => a && siblings.includes(a));
        anchors.sort((a, b) => siblings.indexOf(a) - siblings.indexOf(b));
        if (anchors.length && siblings.indexOf(this.frame) > siblings.indexOf(anchors[0]))
            Main.uiGroup.set_child_below_sibling(this.frame, anchors[0]);
        if (!this.reserving) {
            layout._chrome.modifyActorParams(this.reserve, { affectsStruts: true });
            this.reserving = true;
        }
        this.frame.show();
        let focus = global.display.focus_window;
        this.rememberFocus();
        let tracker = Cinnamon.WindowTracker.get_default();
        // Compare only the state that affects rendering; keep existing
        // actors on an unchanged tick or while a context menu is open.
        let sig = JSON.stringify([
            this.showTitles,
            this.contentAlignment,
            this.groupAlignment,
            style,
            gap,
            radius,
            this.buttonWidth,
            this.iconSize,
            this.fontSize,
            this.buttonShadows,
            this.inactiveOpacity,
            this.hoverOpacity,
            this.activeOpacity,
            this.hoverHighlight,
            style === 'manila' ? [
                this.folderShoulder,
                this.folderVertical,
                this.folderGap,
                this.folderBorder,
                this.folderInactive,
                this.folderActive,
                this.folderText,
                this.folderOutline,
                this.folderShadows,
                this.folderStacking,
                this.folderBold,
                this.folderDynamic,
                this.folderRise,
                this.folderReduction,
                this.folderRecent,
                this.mru
            ] : null,
            wins.map(w => [
                w.get_stable_sequence(),
                w.get_title(),
                w.minimized,
                w === focus,
                (tracker.get_window_app(w) || { get_id: () => '' }).get_id()
            ])
        ]);
        if (sig === this.signature || (this.menu && this.menu.isOpen)) {
            this.hideNative(panelId);
            return;
        }
        this.signature = sig;
        this.clearItems();
        if (style === 'manila') {
            // Each content cell is disjoint. Reserve room for outer flares
            // within the screen, and paint all shapes behind the input row.
            let margin = Math.min(Math.floor(m.width / 4), Math.ceil(clamp(this.folderShoulder, 6, 26, 14) * scale) + 4 * scale);
            let cell = Math.max(1, Math.min(clamp(this.buttonWidth, 55, 300, 130) * scale, Math.floor((m.width - 2 * margin) / Math.max(1, wins.length))));
            const start = margin + groupOffset(m.width - 2 * margin, cell * wins.length, this.groupAlignment);
            this.bar.hide();
            this.folderControls.show();
            let g = folderGeometry(cell, upper - 2 * scale, scale, this.folderShoulder, this.folderVertical, this.folderGap);
            // Create interactive content in stable order and background shapes
            // in MRU order. No overlapping reactive actors or layout reordering.
            let ranked = folderRank(wins.map(w => w.get_stable_sequence()), this.mru, true).reverse();
            let recent = ranked.filter(id => !focus || id !== focus.get_stable_sequence()).slice(0, clamp(this.folderRecent, 0, 8, 2));
            for (let i = 0; i < wins.length; i++) {
                let w = wins[i], active = w === focus && !w.minimized;
                let h = folderHeight(g.h, scale, this.folderDynamic, active, recent.includes(w.get_stable_sequence()), this.folderRise, this.folderReduction);
                let shape = { ...g, h, v: Math.min(g.v, Math.max(0, h - 2 * scale)) };
                this.addWindow(w, tracker, cell, h + 2 * scale, focus, style, 0, shape, start + i * cell, g.h - h);
            }
            this.stackFolders();
            this.hideNative(panelId);
            return;
        }
        this.folderControls.hide();
        this.bar.show();
        this.bar.set_position(0, 0);
        this.bar.set_size(m.width, upper);
        let actualGap = Math.min(gap, Math.max(0, Math.floor((m.width / scale - 8 - wins.length) / Math.max(1, wins.length - 1))));
        this.bar.set_style('spacing: ' + actualGap + 'px;');
        let width = Math.max(1, Math.min(clamp(this.buttonWidth, 55, 300, 130) * scale, Math.floor((m.width - 8 * scale - actualGap * scale * Math.max(0, wins.length - 1)) / Math.max(1, wins.length))));
        // The BoxLayout has 4 logical pixels of padding on each side.
        const occupied = Math.min(m.width, 8 * scale + width * wins.length + actualGap * scale * Math.max(0, wins.length - 1));
        this.bar.set_position(groupOffset(m.width, occupied, this.groupAlignment), 0);
        this.bar.set_size(occupied, upper);
        for (let w of wins)
            this.addWindow(w, tracker, width, upper, focus, style, radius);
        this.hideNative(panelId);
    }
    // Read live native applet settings; never instantiate a second applet or
    // write its preferences. Reconcile only the temporary actors we own.
    nativeApplet(parts) {
        const definition = AppletManager.getAppletDefinition({ real_uuid: parts[3], applet_id: parts[4] });
        return definition && definition.applet;
    }
    launcherIds(applet, key) {
        const ids = applet && applet.settings && applet.settings.getValue(key);
        if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string'))
            throw Error(_('Cannot read native pinned applications safely'));
        return ids;
    }
    clearLauncherStrip(source) {
        const strip = this.launcherStrips.get(source);
        if (!strip)
            return;
        this.launcherStrips.delete(source);
        safely(() => strip.actor.destroy());
    }
    syncLaunchers(panelId, grouped) {
        const used = new Set();
        const existing = global.settings.get_strv('enabled-applets').map(entry => entry.split(':'))
            .filter(p => p[0] === 'panel' + panelId && p[3] === 'panel-launchers@cinnamon.org');
        if (grouped.length) {
            for (const parts of existing) {
                const applet = this.nativeApplet(parts);
                if (!applet || !applet.actor)
                    return false;
                if (applet.actor.visible)
                    for (const id of this.launcherIds(applet, 'launcherList'))
                        used.add(id);
            }
        }
        const desired = new Set();
        for (const applet of grouped) {
            const source = applet.actor;
            if (!source.visible && !this.nativeActors.has(source))
                continue;
            const ids = this.launcherIds(applet, 'pinned-apps');
            const apps = [];
            const system = Cinnamon.AppSystem.get_default();
            for (const id of ids) {
                if (!id || used.has(id))
                    continue;
                const app = system.lookup_app(id);
                if (!app)
                    continue;
                used.add(id);
                apps.push([id, app]);
            }
            if (!apps.length)
                continue;
            const parent = source.get_parent();
            if (!parent)
                return false;
            if (typeof parent.insert_child_below !== 'function')
                throw Error(_('Native launcher placement unavailable'));
            const size = applet.getPanelIconSize(St.IconType.FULLCOLOR);
            if (!Number.isFinite(size) || size <= 0)
                throw Error(_('Native launcher icon size unavailable'));
            const signature = JSON.stringify([size, global.ui_scale, apps.map(([id]) => id)]);
            desired.add(source);
            const current = this.launcherStrips.get(source);
            if (current && current.signature === signature && current.actor.get_parent() === parent) {
                if (source.get_previous_sibling() !== current.actor)
                    parent.set_child_below_sibling(current.actor, source);
                continue;
            }
            this.clearLauncherStrip(source);
            const actor = new St.BoxLayout({ style_class: 'panel-launchers', reactive: false, y_expand: true });
            // Own the strip before any child is created or inserted.
            this.launcherStrips.set(source, { actor, signature });
            for (const [id, app] of apps) {
                const button = new St.Button({ style_class: 'launcher', reactive: true, can_focus: true,
                    track_hover: true, y_align: St.Align.MIDDLE, accessible_name: app.get_name() });
                actor.add_child(button);
                button.set_child(app.create_icon_texture(size));
                // Tooltip owns its own actor-destroy handler in Cinnamon.
                new Tooltips.PanelItemTooltip({ actor: button }, app.get_name(), St.Side.BOTTOM);
                button.connect('clicked', () => safely(() => app.open_new_window(-1)));
            }
            parent.insert_child_below(actor, source);
        }
        for (const source of this.launcherStrips.keys())
            if (!desired.has(source))
                this.clearLauncherStrip(source);
        return true;
    }
    // Restore only actors this instance actually hid; an initially hidden
    // applet belongs to another owner and must remain hidden on disable.
    hideNative(panelId) {
        const actors = new Set(), grouped = [];
        for (const parts of tasklistDefinitions(panelId)) {
            const applet = this.nativeApplet(parts);
            if (!applet || !applet.actor) {
                if (parts[3] === 'grouped-window-list@cinnamon.org') {
                    this.hideRows();
                    return;
                }
                continue;
            }
            actors.add(applet.actor);
            if (parts[3] === 'grouped-window-list@cinnamon.org')
                grouped.push(applet);
        }
        // Prepare launchers before hiding the source actor. On failure stop()
        // restores the native layout and removes every owned temporary strip.
        if (!this.syncLaunchers(panelId, grouped)) {
            this.hideRows();
            return;
        }
        for (const actor of this.nativeActors) {
            if (!actors.has(actor)) {
                safely(() => actor.show());
                this.nativeActors.delete(actor);
            }
        }
        for (const actor of actors) {
            if (actor.visible) {
                this.nativeActors.add(actor);
                actor.hide();
            }
        }
    }
    restoreNative() {
        for (const source of this.launcherStrips.keys())
            this.clearLauncherStrip(source);
        for (const actor of this.nativeActors)
            safely(() => actor.show());
        this.nativeActors.clear();
    }
    hideRows() {
        this.restoreNative();
        if (this.menu)
            this.closeMenu();
        this.frame.hide();
        if (this.reserving) {
            Main.layoutManager._chrome.modifyActorParams(this.reserve, { affectsStruts: false });
            this.reserving = false;
        }
        this.geometry = '';
        this.signature = '';
    }
    // Coalesce focus notifications at the next main-loop idle, not the
    // 350 ms maintenance timer. Never destroy a button inside its click handler.
    queueFocusRefresh() {
        if (this.focusRefresh || !this.frame || this.stopped || global.settings.get_boolean('panel-edit-mode'))
            return;
        this.focusRefresh = Mainloop.idle_add(() => {
            this.focusRefresh = 0;
            if (!this.frame || this.stopped || global.settings.get_boolean('panel-edit-mode'))
                return false;
            try {
                this.tick();
            }
            catch (e) {
                this.stop();
                global.logError(e);
            }
            return false;
        });
    }
    rememberFocus() {
        let w = global.display.focus_window;
        if (!w || !Main.isInteresting(w) || w.is_skip_taskbar())
            return;
        let id = w.get_stable_sequence();
        if (this.mru[this.mru.length - 1] !== id) {
            this.mru = this.mru.filter(x => x !== id);
            this.mru.push(id);
            if (this.mru.length > 1024)
                this.mru.shift();
        }
    }
    stackFolders() {
        let ids = folderRank(this.folderItems.map(i => i.id), this.mru, this.folderStacking);
        for (let id of ids) {
            let item = this.folderItems.find(i => i.id === id);
            this.folderLayer.set_child_above_sibling(item.draw, null);
        }
    }
    addFolder(w, actor, g, x, active, y = 0) {
        let draw = new St.DrawingArea({ reactive: false });
        // DrawingArea backing coordinates use the actual surface size.
        let scale = global.ui_scale, pad = Math.ceil(2 * scale);
        draw.set_position(x + g.spacing / 2 - g.s - pad, y);
        draw.set_size(Math.ceil(g.w + 2 * pad), Math.ceil(g.h + 2 * scale));
        draw.connect('repaint', area => {
            let cr = area.get_context();
            try {
                let fill = folderColor(active ? this.folderActive : this.folderInactive, active ? [1, .94, .78, 1] : [.875, .792, .596, 1]);
                let edge = folderColor(this.folderOutline, [.65, .545, .34, 1]);
                if (w.minimized && !active)
                    fill = fill.map((c, i) => i === 3 ? c : c * .85);
                if (actor.hover && this.hoverHighlight)
                    fill = fill.map((c, i) => i === 3 ? c : c + (1 - c) * .16);
                let opacity = clamp(actor.hover ? this.hoverOpacity : active ? this.activeOpacity : this.inactiveOpacity, 0, 100, 100) / 100;
                let line = clamp(this.folderBorder, 0, 3, 1) * scale;
                let inset = Math.max(.5, line / 2), shape = { ...g, h: Math.max(1, g.h - inset) };
                shape.v = Math.min(shape.v, Math.max(0, shape.h - 1));
                if (this.folderShadows && this.buttonShadows) {
                    folderPath(cr, shape, pad + scale, inset + scale);
                    cr.setSourceRGBA(0, 0, 0, .20 * opacity);
                    cr.fill();
                }
                folderPath(cr, shape, pad, inset);
                cr.setSourceRGBA(fill[0], fill[1], fill[2], fill[3] * opacity);
                if (line > 0) {
                    cr.fillPreserve();
                    cr.setLineWidth(line);
                    cr.setSourceRGBA(edge[0], edge[1], edge[2], edge[3] * opacity);
                    cr.stroke();
                }
                else
                    cr.fill();
            }
            finally {
                cr.$dispose();
            }
        });
        this.folderLayer.add_child(draw);
        this.folderItems.push({ id: w.get_stable_sequence(), draw });
        actor.connect('notify::hover', () => draw.queue_repaint());
    }
    addWindow(w, tracker, width, height, focus, style, radius, g = null, x = 0, y = 0) {
        let actor = new St.Button({
            style_class: 'enhanced-panel-window enhanced-panel-' + style,
            reactive: true,
            can_focus: true,
            track_hover: true,
            x_align: contentAlign(this.contentAlignment),
            y_align: St.Align.MIDDLE,
            x_fill: false,
            y_fill: false
        });
        actor.set_width(width);
        actor.set_height(height - 2 * global.ui_scale);
        let active = w === focus && !w.minimized;
        let paint = () => actor.set_style('border-radius: ' + radius + 'px; font-size: ' + clamp(this.fontSize, 9, 16, 11) + 'pt; background-color: ' + buttonBackground(style, active, actor.hover, this.hoverHighlight, this.inactiveOpacity, this.hoverOpacity, this.activeOpacity) + ';');
        if (style === 'manila') {
            let c = folderColor(this.folderText, [.224, .18, .125, 1]);
            actor.set_clip_to_allocation(true);
            actor.set_style('background-color: transparent; border: 0; border-radius: 0; box-shadow: none; padding: 0 ' + Math.min(Math.max(0, Math.floor(width / global.ui_scale / 4)), Math.ceil((g.s + g.spacing / 2) / global.ui_scale + 2)) + 'px; color: rgba(' + c.slice(0, 3).map(x => Math.round(x * 255)).join(',') + ',' + c[3] + '); font-size: ' + clamp(this.fontSize, 9, 16, 11) + 'pt; font-weight: ' + (active && this.folderBold ? 'bold' : 'normal') + ';');
            this.addFolder(w, actor, g, x, active, y);
        }
        else {
            paint();
            actor.connect('notify::hover', paint);
        }
        let box = new St.BoxLayout({ style_class: 'enhanced-panel-window-content', x_expand: false, y_align: Clutter.ActorAlign.CENTER });
        let app = tracker.get_window_app(w);
        let iconSize = Math.min(clamp(this.iconSize, 12, 28, 20), Math.max(12, Math.floor((height + y) / global.ui_scale) - 8));
        if (g)
            iconSize = Math.max(1, Math.min(iconSize, Math.floor((g.body - 2 * g.s) / global.ui_scale) - 4));
        let icon = app ? app.create_icon_texture_for_window(iconSize, w) : new St.Icon({ icon_name: 'application-x-executable', icon_size: iconSize, y_align: Clutter.ActorAlign.CENTER });
        box.add_child(icon);
        if (this.showTitles && (g ? g.body - 2 * g.s > 45 * global.ui_scale : width > 45)) {
            let title = (w.get_title() || _('Untitled')).replace(/\s/g, ' ').slice(0, 300);
            let label = new St.Label({
                text: w.minimized ? '[' + title + ']' : title,
                y_align: Clutter.ActorAlign.CENTER,
                x_align: Clutter.ActorAlign.START,
                x_expand: false
            });
            label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            box.add_child(label);
        }
        // St.Button inherits St.Bin: align its child directly using St.Align.
        actor.set_child(box);
        if (style === 'raised' && this.buttonShadows)
            actor.add_style_class_name('enhanced-panel-shadow');
        if (style !== 'manila' && w === focus && !w.minimized)
            actor.add_style_class_name('enhanced-panel-active');
        if (style !== 'manila' && w.minimized)
            actor.add_style_class_name('enhanced-panel-minimized');
        actor.connect('clicked', () => {
            this.closeMenu();
            if (global.display.focus_window === w && !w.minimized)
                w.minimize();
            else
                Main.activateWindow(w, global.get_current_time());
        });
        actor.connect('button-press-event', (_a, e) => {
            if (e.get_button() === 3) {
                this.openMenu(actor, w, e.get_coords()[0]);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        if (g) {
            actor.set_position(x, y);
            this.folderControls.add_child(actor);
        }
        else
            this.bar.add_child(actor);
        this.items.push(actor);
        Main.layoutManager.trackChrome(actor, { affectsStruts: false, affectsInputRegion: true });
    }
    openMenu(actor, w, clickX) {
        this.closeMenu();
        this.menu = new PopupMenu.PopupMenu(actor, St.Side.BOTTOM);
        Main.uiGroup.add_actor(this.menu.actor);
        this.menu.actor.hide();
        this.manager = new PopupMenu.PopupMenuManager({ actor: actor });
        this.manager.addMenu(this.menu);
        let add = (label, fn, target = this.menu) => {
            let item = new PopupMenu.PopupMenuItem(label);
            item.connect('activate', () => {
                try {
                    fn();
                }
                catch (e) {
                    global.logError(e);
                }
            });
            target.addMenuItem(item);
        };
        let open = () => {
            if (Number.isFinite(clickX))
                this.menu.shiftToPosition(clickX);
            this.menu.open(false);
        };
        if (!w) {
            this.closeMenu();
            return;
        }
        add(_('Activate'), () => Main.activateWindow(w, global.get_current_time()));
        add(_('Minimize'), () => w.minimize());
        add(w.get_maximized() ? _('Unmaximize') : _('Maximize'), () => {
            let flags = Meta.MaximizeFlags.HORIZONTAL | Meta.MaximizeFlags.VERTICAL;
            if (w.get_maximized())
                w.unmaximize(flags);
            else
                w.maximize(flags);
        });
        add(_('Close'), () => w.delete(global.get_current_time()));
        open();
    }
    launchSettings() {
        Util.spawn(['xlet-settings', 'extension', UUID]);
    }
    ensureLowerMenu(panel) {
        let menu = panel._context_menu;
        if (!menu || menu === this.lowerMenu)
            return;
        this.removeLowerMenu();
        let item = new PopupMenu.PopupMenuItem(_('Enhanced Panel Settings'));
        item.connect('activate', () => this.launchSettings());
        // Own the item before insertion so a partial failure can be cleaned up.
        this.lowerMenu = menu;
        this.lowerItem = item;
        menu.addMenuItem(item, 1);
    }
    removeLowerMenu() {
        const item = this.lowerItem, menu = this.lowerMenu;
        this.lowerItem = null;
        this.lowerMenu = null;
        if (!item)
            return;
        // Let Cinnamon update its active item and menu length first. On
        // Cinnamon 6.6.9 the parent may retain the item's destroy handler
        // (upstream issue #13956). Release only our item's managed signals;
        // never disconnect sibling items or modify global menu prototypes.
        safely(() => item.destroy());
        if (menu && menu._signals && typeof menu._signals.disconnect === 'function')
            safely(() => menu._signals.disconnect(null, item));
    }
    closeMenu() {
        if (this.menu && this.menu.isOpen)
            this.menu.close(false);
        if (this.menu) {
            this.menu.destroy();
            this.menu = null;
        }
        this.manager = null;
    }
    clearItems() {
        safely(() => this.closeMenu());
        for (const actor of this.items) {
            safely(() => Main.layoutManager.untrackChrome(actor));
            safely(() => actor.destroy());
        }
        this.items = [];
        for (const item of this.folderItems)
            safely(() => item.draw.destroy());
        this.folderItems = [];
    }
    cancelSource(key) {
        const id = this[key];
        this[key] = 0;
        if (id)
            safely(() => Mainloop.source_remove(id));
    }
    // Leave only the settings bindings and edit-mode observer alive while
    // Cinnamon owns panel editing. Remove chrome rather than merely hiding it.
    suspendRuntime() {
        this.cancelSource('focusRefresh');
        this.cancelSource('timer');
        for (const [key, owner] of [['focusSignal', global.display], ['stageSignal', global.stage]]) {
            if (this[key])
                safely(() => owner.disconnect(this[key]));
            this[key] = 0;
        }
        this.clearItems();
        this.removeLowerMenu();
        this.restoreNative();
        for (const key of ['frame', 'reserve']) {
            if (this[key]) {
                safely(() => Main.layoutManager.removeChrome(this[key]));
                safely(() => this[key].destroy());
                this[key] = null;
            }
        }
        this.bar = this.rail = this.folderLayer = this.folderControls = null;
        this.geometry = this.signature = '';
        this.reserving = false;
        this.workspace = null;
    }
    // Idempotent teardown also runs after partial initialization or failure.
    stop() {
        if (this.stopped)
            return;
        this.stopped = true;
        this.cancelSource('editResume');
        if (this.editSignal)
            safely(() => global.settings.disconnect(this.editSignal));
        this.editSignal = 0;
        this.suspendRuntime();
        if (this.settings)
            safely(() => this.settings.finalize());
        this.settings = null;
        this.bar = this.rail = this.folderLayer = this.folderControls = null;
        this.workspace = null;
        this.mru = [];
    }
}
function enable() {
    if (instance)
        disable();
    instance = new Taskbar();
    try {
        instance.start();
    }
    catch (error) {
        instance.stop();
        instance = null;
        throw error;
    }
}
function disable() {
    if (instance) {
        instance.stop();
        instance = null;
    }
}
