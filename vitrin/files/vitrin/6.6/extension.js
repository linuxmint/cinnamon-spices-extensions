const { Cinnamon, Clutter, Gio, GLib, GObject, Meta, St } = imports.gi;
const Main = imports.ui.main;
const Settings = imports.ui.settings;
const PanelModule = imports.ui.panel;
const PopupMenu = imports.ui.popupMenu;
const AppletManager = imports.ui.appletManager;
const Me = imports.ui.extension.getCurrentExtension?.();
const load = name => Me ? Me.imports[name] : require(`./${name}.js`);
const Lib = load('lib');
const Shaders = load('shaders');

const FORWARDED = [Clutter.EventType.BUTTON_PRESS, Clutter.EventType.SCROLL];
const POSITION_CLASS = ['panel-top', 'panel-bottom', 'panel-left', 'panel-right'];
const MENU_APPLET = 'menu@cinnamon.org';
const MENU_KEYS = Lib.MENU_STYLE_KEYS.map(key => `menu-${key}`);
const REBUILD_KEYS = ['background', 'menu-background', 'edge-buttons', 'instant-hide'];
const LIVE_KEYS = ['gap', 'side-margin', 'inner-padding', 'round-menu', ...Lib.STYLE_KEYS, ...MENU_KEYS]
    .filter(key => !REBUILD_KEYS.includes(key));
const MENU_CLASSES = ['vitrin-menu', 'vitrin-menu-glass', 'vitrin-light'];
const ATTENTION_ALPHA = 0.75;
const SAMPLES_PER_REGION = 6;
const MENU_SAMPLES = 4;
const IDLE_INTERVAL = 1000;
const DRAG_INTERVAL = 150;
const FADE = 70;
const FADE_FROM = 150;
const SLIDE_TIME = 200;
const MEASURE_TIMEOUT = 500000;

let meta, settings, signals, pending, highlights, menuPatch, BlurEffect, GlassEffect, RoundEffect;
let tickTimer = 0, soonTimer = 0, releaseId = 0, epoch = 0, writing = false, rewrite = false, dragging = false;
const config = {};
const panels = new Map();
const menus = new Map();

function init(metadata) {
    meta = metadata;
    BlurEffect = shaderEffect('blur');
    GlassEffect = shaderEffect('glass');
    RoundEffect = shaderEffect('round');
}

function shaderEffect(name) {
    const source = Shaders[name];
    const locations = {};
    return GObject.registerClass({
        GTypeName: `Vitrin_${name}_${GLib.uuid_string_random().replace(/-/g, '')}`,
    }, class extends Cinnamon.GLSLEffect {
        vfunc_build_pipeline() {
            this.add_glsl_snippet(Cinnamon.SnippetHook.FRAGMENT, source, 'effect_main();', true);
        }

        vfunc_paint_target(...args) {
            const [, texWidth, texHeight] = this.get_target_size();
            const uniforms = this.uniforms ??= {};
            const sent = this.sent ??= {};
            uniforms.tex_width = texWidth;
            uniforms.tex_height = texHeight;
            for (const key in uniforms) {
                if (sent[key] === uniforms[key])
                    continue;
                sent[key] = uniforms[key];
                this.set_uniform_float(locations[key] ??= this.get_uniform_location(key), 1, [uniforms[key]]);
            }
            super.vfunc_paint_target(...args);
        }
    });
}

function enable() {
    settings = new Settings.ExtensionSettings(config, meta.uuid);
    LIVE_KEYS.forEach(key => settings.bind(key, Lib.camel(key), refresh));
    REBUILD_KEYS.forEach(key => settings.bind(key, Lib.camel(key), rebuild));
    settings.bind('menu-follow', 'menuFollow', follow => {
        if (!follow)
            Lib.MENU_STYLE_KEYS.forEach(key => settings.setValue(`menu-${key}`, settings.getValue(key)));
        rebuild();
    });
    signals = [];
    const on = (obj, name, fn) => signals.push([obj, obj.connect(name, fn)]);
    const repopulate = (group, actor) => {
        surfaces().forEach(s => populate(s.scene));
        soon();
        if (actor instanceof Meta.WindowActor) {
            const id = actor.connect('first-frame', () => {
                actor.disconnect(id);
                soon();
            });
        }
    };
    const drag = active => {
        dragging = active;
        restartTicks();
        soon();
    };
    on(global.display, 'grab-op-begin', () => drag(true));
    on(global.display, 'grab-op-end', () => drag(false));
    on(global.display, 'restacked', () => repopulate());
    on(global.display, 'gl-video-memory-purged', loadHighlights);
    on(global.workspace_manager, 'active-workspace-changed', soon);
    on(global.settings, 'changed::panels-enabled', refresh);
    on(Main.layoutManager, 'monitors-changed', refresh);
    on(Main.themeManager, 'theme-set', loadHighlights);
    const groups = new Set([global.window_group, global.bottom_window_group, ...backgroundActors().map(actor => actor?.get_parent())]);
    for (const group of [...groups].filter(Boolean)) {
        on(group, 'actor-added', repopulate);
        on(group, 'actor-removed', () => repopulate());
    }
    try {
        patchMenus();
        refresh();
    } catch (e) {
        disable();
        throw e;
    }
    return { _uuid: meta.uuid, restoreDefaults };
}

function restoreDefaults() {
    for (const [key, data] of Object.entries(settings.settingsData))
        if (data?.default !== undefined)
            settings.setValue(key, data.default);
    rebuild();
}

function disable() {
    epoch++;
    rewrite = false;
    signals.forEach(([obj, id]) => obj.disconnect(id));
    stopTicks();
    unpatchMenus();
    menus.forEach(detachMenu);
    menus.clear();
    unloadHighlights();
    deleteStylesheet();
    endRelease();
    panels.forEach(detach);
    panels.clear();
    settings.finalize();
}

function rebuild() {
    const open = [...menus.keys()].filter(menu => menu.isOpen);
    menus.forEach(detachMenu);
    menus.clear();
    panels.forEach(detach);
    panels.clear();
    refresh();
    open.forEach(menu => buildMenuGlass(attachMenu(menu)));
}

function panelStyle() {
    return Lib.styleFor(config, 'panel');
}

function menuStyle() {
    return Lib.styleFor(config, 'menu');
}

function surfaces() {
    return [...panels.values(), ...[...menus.values()].filter(ms => ms.menu.actor.visible)].filter(s => s.scene && !s.detached);
}

function attentionColor() {
    const probe = new St.Widget({ style_class: 'grouped-window-list-item-demands-attention', visible: false });
    Main.uiGroup.add_child(probe);
    const node = probe.get_theme_node();
    const [type, start] = node.get_background_gradient();
    const color = type === St.GradientType.NONE ? node.get_background_color() : start;
    probe.destroy();
    return color.alpha ? `rgba(${color.red}, ${color.green}, ${color.blue}, ${ATTENTION_ALPHA})` : null;
}

function loadHighlights() {
    const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
    const panelLook = panelStyle(), menuLook = menuStyle();
    const panelOptions = {
        radius: panelLook.highlightRadius,
        color: panelLook.highlightColor,
        roundMenu: config.roundMenu,
        attention: attentionColor(),
        shadow: panelLook.glyphShadow,
    };
    const menuOptions = {
        glass: menuLook.background === 'glass',
        radius: menuLook.radius,
        shadow: menuLook.shadow,
        highlightColor: menuLook.highlightColor,
        glyphShadow: menuLook.glyphShadow,
        assets: meta.path,
    };
    const key = JSON.stringify([panelOptions, menuOptions]);
    if (highlights && highlights.theme === theme && highlights.key === key)
        return;
    if (writing) {
        rewrite = true;
        return;
    }
    const scope = `vitrin-${GLib.uuid_string_random().slice(0, 8)}`;
    const path = stylesheetPath();
    const css = Lib.highlightCss(scope, panelOptions) + Lib.menuCss(scope, menuOptions);
    const started = epoch;
    writing = true;
    Gio.File.new_for_path(path).replace_contents_bytes_async(new GLib.Bytes(new TextEncoder().encode(css)), null, false,
        Gio.FileCreateFlags.NONE, null, (file, result) => {
            writing = false;
            try {
                file.replace_contents_finish(result);
            } catch (e) {
                global.logError(`${meta.uuid}: could not write ${path}: ${e.message}`);
                return;
            }
            if (started !== epoch) {
                if (!rewrite)
                    return deleteStylesheet();
                rewrite = false;
                return loadHighlights();
            }
            unloadHighlights();
            theme.load_stylesheet(path);
            highlights = { theme, path, key, scope };
            panels.forEach((s, panel) => panel._destroyed || panel.actor.add_style_class_name(scope));
            menus.forEach(ms => ms.dead || ms.menu.actor.add_style_class_name(scope));
            if (rewrite) {
                rewrite = false;
                loadHighlights();
            }
        });
}

function stylesheetPath() {
    return `${GLib.get_user_runtime_dir()}/${meta.uuid}.css`;
}

function unloadHighlights() {
    if (!highlights)
        return;
    panels.forEach((s, panel) => panel._destroyed || panel.actor.remove_style_class_name(highlights.scope));
    menus.forEach(ms => ms.dead || ms.menu.actor.remove_style_class_name(highlights.scope));
    highlights.theme.unload_stylesheet(highlights.path);
    highlights = null;
}

function deleteStylesheet() {
    if (writing)
        return;
    Gio.File.new_for_path(stylesheetPath()).delete_async(GLib.PRIORITY_DEFAULT, null, (file, result) => {
        try {
            file.delete_finish(result);
        } catch (e) {}
    });
}

function refresh() {
    loadHighlights();
    const style = panelStyle();
    for (const [panel, s] of panels) {
        if (panel._destroyed) {
            detach(s, panel);
            panels.delete(panel);
        }
    }
    for (const panel of Main.panelManager.panels) {
        if (!panel || panel._destroyed)
            continue;
        const s = panels.get(panel) || attach(panel);
        const p = Lib.barPadding(panel.is_vertical, config.gap, config.sideMargin, config.innerPadding);
        if (!s.effects) {
            s.bg.style_class = POSITION_CLASS[panel.panelPosition];
            s.bg.style = `border-radius: ${style.radius}px; box-shadow: 0 1px 6px rgba(0,0,0,${style.shadow});`;
        }
        const padding = modern(panel) ? '' : `padding: ${p.top}px ${p.right}px ${p.bottom}px ${p.left}px; `;
        panel.actor.set_style(`${padding}background-color: transparent; background-image: none; ` +
                              'background-gradient-direction: none; border-image: none; box-shadow: none; border: none;');
        if (modern(panel))
            insetBoxes(panel);
        panel._moveResizePanel();
        if (s.scene && !panel.actor.get_transition('x') && !panel.actor.get_transition('y'))
            syncScene(panel, s);
        s.bg.queue_relayout();
        if (modern(panel))
            allocate(panel, s);
        if (!adapting(s))
            regions(panel).forEach(box => setLight(panel, box, false, false));
    }
    menus.forEach(ms => {
        styleMenu(ms);
        ms.menu._boxWrapper.queue_relayout();
    });
    restartTicks();
    soon();
}

function modern(panel) {
    return panel instanceof St.Widget;
}

function insets(panel) {
    const p = Lib.barPadding(panel.is_vertical, config.gap, config.sideMargin, config.innerPadding);
    return Object.fromEntries(Object.entries(p).map(([side, value]) => [side, value * global.ui_scale]));
}

function insetBoxes(panel) {
    const p = Lib.barPadding(panel.is_vertical, config.gap, config.sideMargin, config.innerPadding);
    const rtl = !panel.is_vertical && panel.get_direction() === St.TextDirection.RTL;
    const [first, , last] = rtl ? [...regions(panel)].reverse() : regions(panel);
    const along = panel.is_vertical ? ['top', 'bottom'] : ['left', 'right'];
    for (const box of regions(panel)) {
        const m = { ...p, [along[0]]: box === first ? p[along[0]] : 0, [along[1]]: box === last ? p[along[1]] : 0 };
        box.set_style(`margin: ${m.top}px ${m.right}px ${m.bottom}px ${m.left}px;`);
    }
}

function placeChild(actor, box, flags) {
    if (flags === undefined)
        actor.allocate(box);
    else
        actor.allocate(box, flags);
}

function adapting(s) {
    return panelStyle().adaptGlyphs && !!s.effects;
}

function regions(panel) {
    return [panel._leftBox, panel._centerBox, panel._rightBox];
}

function restartTicks() {
    stopTicks();
    const glass = [...panels.values()].filter(s => s.effects);
    if (!glass.length)
        return;
    const fast = dragging && glass.some(adapting);
    tickTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, fast ? DRAG_INTERVAL : IDLE_INTERVAL, () => {
        measureAll();
        return GLib.SOURCE_CONTINUE;
    });
}

function stopTicks() {
    for (const id of [tickTimer, soonTimer])
        if (id)
            GLib.source_remove(id);
    tickTimer = soonTimer = 0;
}

function soon() {
    if (soonTimer)
        return;
    soonTimer = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
        soonTimer = 0;
        measureAll();
        return GLib.SOURCE_REMOVE;
    });
}

function iconName(icon) {
    try {
        return icon.icon_name || (icon.gicon ? icon.gicon.to_string() : '');
    } catch (e) {
        return '';
    }
}

function glyphs(actor, out = []) {
    if (actor instanceof St.Label) {
        out.push(actor);
    } else if (actor instanceof St.Icon) {
        const glyph = Lib.isGlyphIcon(actor.get_style_class_name(), iconName(actor));
        if (glyph !== actor.has_style_class_name('vitrin-glyph'))
            glyph ? tagIcon(actor) : untagIcon(actor);
        if (glyph)
            out.push(actor);
    }
    for (const child of actor.get_children())
        glyphs(child, out);
    return out;
}

function iconSize(icon) {
    return icon.get_theme_node().get_length('icon-size');
}

function tagIcon(icon) {
    const size = icon.icon_size < 0 && icon.get_stage() ? iconSize(icon) : 0;
    icon.add_style_class_name('vitrin-glyph');
    if (size && iconSize(icon) !== size) {
        icon.icon_size = Math.round(size / St.ThemeContext.get_for_stage(global.stage).scale_factor);
        icon._vitrinPinned = true;
    }
}

function untagIcon(icon) {
    icon.remove_style_class_name('vitrin-glyph');
    if (icon._vitrinPinned) {
        icon.icon_size = -1;
        delete icon._vitrinPinned;
    }
}

function untag(actor) {
    glyphs(actor).forEach(item => {
        item.remove_transition('opacity');
        item.opacity = 255;
        if (item instanceof St.Icon)
            untagIcon(item);
    });
}

function measureAll() {
    panels.forEach((s, panel) => {
        if (panel._destroyed || !s.effects)
            return;
        regions(panel).forEach(box => glyphs(box));
        if (busy(s) || !adapting(s) || panel._hidden || !panel.actor.visible)
            return;
        if (panel.actor.get_transition('x') || panel.actor.get_transition('y'))
            return;
        measure(panel, s);
    });
}

function shownOffset(panel) {
    const m = panel.monitor, a = panel.actor;
    const target = [
        [a.x, m.y],
        [a.x, m.y + m.height - a.get_height()],
        [m.x, a.y],
        [m.x + m.width - a.get_width(), a.y],
    ][panel.panelPosition];
    return [target[0] - a.x, target[1] - a.y];
}

function busy(s) {
    return s.measuring && GLib.get_monotonic_time() - s.measuring < MEASURE_TIMEOUT;
}

function pick(points, done) {
    const lums = new Array(points.length);
    let left = points.length;
    if (!left)
        return;
    const screenshot = new Cinnamon.Screenshot();
    points.forEach(([x, y], i) => screenshot.pick_color(x, y, (shot, ok, color) => {
        lums[i] = Lib.luminance(color);
        if (!--left)
            done(lums);
    }));
}

function average(values) {
    return values.reduce((a, b) => a + b, 0) / values.length;
}

function measure(panel, s, [dx, dy] = [0, 0], fade = true) {
    const [ax, ay] = panel.actor.get_transformed_position();
    const x = ax + dx, y = ay + dy;
    const scale = global.ui_scale;
    const bands = Lib.sampleBands(panel.is_vertical, { x, y, width: panel.actor.get_width(), height: panel.actor.get_height() },
        config.gap, config.innerPadding, scale);
    const here = { x: ax, y: ay, width: panel.actor.get_width(), height: panel.actor.get_height() };
    const jobs = regions(panel).filter(box => box.width > 0 && box.height > 0).map(box => {
        const [bx, by] = box.get_transformed_position();
        const region = { x: bx + dx, y: by + dy, width: box.width, height: box.height };
        const points = Lib.samplePoints(panel.is_vertical, region, bands, SAMPLES_PER_REGION);
        return { box, points: dx || dy ? Lib.outside(points, here) : points };
    }).filter(job => job.points.length);
    if (!jobs.length)
        return;
    s.measuring = GLib.get_monotonic_time();
    const generation = s.generation = (s.generation ?? 0) + 1;
    pick(jobs.flatMap(job => job.points), lums => {
        if (generation !== s.generation)
            return;
        s.measuring = 0;
        if (s.detached || panel._destroyed || !adapting(s))
            return;
        let offset = 0;
        for (const { box, points } of jobs) {
            const lum = average(lums.slice(offset, offset += points.length));
            setLight(panel, box, Lib.isLight(box.has_style_class_name('vitrin-light'), lum), fade);
        }
    });
}

function setLight(panel, box, light, fade) {
    if (box.has_style_class_name('vitrin-light') === light)
        return;
    light ? box.add_style_class_name('vitrin-light') : box.remove_style_class_name('vitrin-light');
    if (!fade || panel._hidden)
        return;
    for (const item of glyphs(box)) {
        item.opacity = FADE_FROM;
        item.ease({ opacity: 255, duration: FADE, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
    }
}

function createGlass(s) {
    s.bg = new St.Widget({ clip_to_allocation: true });
    s.scene = new Clutter.Actor();
    s.scene.set_flags(Clutter.ActorFlags.NO_LAYOUT);
    s.bg.add_child(s.scene);
    populate(s.scene);
    s.effects = [new GlassEffect(), new BlurEffect(), new BlurEffect()];
    s.effects.forEach(effect => s.bg.add_effect(effect));
}

function syncScene(panel, s) {
    s.scene.visible = !(panel._hidden && config.gap > 0);
}

function setGlass(s, width, height, inset, style) {
    const [glass, blurY, blurX] = s.effects;
    const scale = global.ui_scale;
    const step = style.blur * scale / 4;
    blurX.uniforms = { dx: step, dy: 0 };
    blurY.uniforms = { dx: 0, dy: step };
    blurX.enabled = blurY.enabled = step > 0;
    glass.uniforms = Lib.glassUniforms(width, height, inset, style, scale);
}

function attach(panel) {
    const s = { ids: [], orig: panel.actor.get_style(), mouse: false, leftAt: 0 };
    const glass = panelStyle().background === 'glass';
    if (glass) {
        createGlass(s);
        const follow = () => {
            s.scene.set_position(-panel.actor.x, -panel.actor.y);
            if (!panel.actor.get_transition('x') && !panel.actor.get_transition('y'))
                syncScene(panel, s);
            if (adapting(s))
                soon();
        };
        s.ids.push(panel.actor.connect('notify::x', follow), panel.actor.connect('notify::y', follow),
                   panel.actor.connect('transitions-completed', () => {
                       syncScene(panel, s);
                       soon();
                   }));
        follow();
    } else {
        s.bg = new St.Widget();
    }
    panel.actor.insert_child_at_index(s.bg, 0);
    panel.actor.add_style_class_name('vitrin');
    if (highlights)
        panel.actor.add_style_class_name(highlights.scope);
    if (glass)
        panel.actor.add_style_class_name('vitrin-glass');
    if (modern(panel)) {
        s.boxStyles = regions(panel).map(box => box.get_style());
        s.ids.push(panel.connect('notify::allocation', () => allocate(panel, s)));
    } else {
        s.ids.push(panel.actor.connect('allocate', (actor, box, flags) => allocate(panel, s, flags)));
    }
    if (config.edgeButtons)
        s.ids.push(panel.actor.connect('captured-event', (actor, event) => forward(panel, event)));

    const base = () => PanelModule.Panel.prototype._getScaledPanelHeight.call(panel);
    panel._getScaledPanelHeight = () => base() + Lib.extraThickness(config.gap, config.innerPadding, global.ui_scale);
    const size = modern(panel) ? 'heightForZones' : 'height';
    panel._setPanelHeight = () => {
        const height = base();
        if (height === panel[size])
            return;
        panel[size] = height;
        panel._onPanelZoneSizesChanged();
        panel.emit('size-changed', height);
    };
    if (config.instantHide) {
        panel._queueShowHidePanel = () => {
            const d = Lib.dodge(s, {
                shouldShow: panel._shouldShow,
                mouseEntered: panel._mouseEntered,
                now: Date.now(),
                hideDelay: panel._getProperty('panels-hide-delay', 'i'),
            });
            s.mouse = d.mouse;
            s.leftAt = d.leftAt;
            if (!d.hideNow)
                return PanelModule.Panel.prototype._queueShowHidePanel.call(panel);
            if (panel._showHideTimer) {
                GLib.source_remove(panel._showHideTimer);
                panel._showHideTimer = 0;
            }
            panel._hidePanel();
        };
    }

    panel._showPanel = () => {
        s.scene?.show();
        if (panel._hidden && adapting(s))
            measure(panel, s, shownOffset(panel), false);
        return PanelModule.Panel.prototype._showPanel.call(panel);
    };

    panels.set(panel, s);
    return s;
}

function detach(s, panel) {
    s.detached = true;
    s.ids.forEach(id => panel.actor.disconnect(id));
    if (panel._destroyed) {
        s.bg.destroy();
        return;
    }
    for (const box of regions(panel)) {
        untag(box);
        setLight(panel, box, false, false);
    }
    s.bg.destroy();
    panel.actor.remove_style_class_name('vitrin');
    panel.actor.remove_style_class_name('vitrin-glass');
    if (highlights)
        panel.actor.remove_style_class_name(highlights.scope);
    panel.actor.set_style(s.orig);
    if (s.boxStyles)
        regions(panel).forEach((box, i) => box.set_style(s.boxStyles[i]));
    delete panel._getScaledPanelHeight;
    delete panel._setPanelHeight;
    delete panel._queueShowHidePanel;
    delete panel._showPanel;
    panel._moveResizePanel();
}

function allocate(panel, s, flags) {
    const b = panel.actor.get_allocation_box();
    const width = b.get_width(), height = b.get_height(), scale = global.ui_scale;
    const box = Lib.barBox(panel.is_vertical, width, height, config.gap, config.sideMargin, scale);
    if (s.effects) {
        setGlass(s, width, height, { x: box.x1, y: box.y1 }, panelStyle());
        placeChild(s.bg, new Clutter.ActorBox({ x1: 0, y1: 0, x2: width, y2: height }), flags);
    } else {
        placeChild(s.bg, new Clutter.ActorBox(box), flags);
    }
}

function panelOf(menu) {
    const found = menu.getPanel();
    return [...panels.keys()].find(panel => (panel === found || panel.actor === found) && !panel._destroyed && !panels.get(panel).detached);
}

function isHome(menu) {
    return (AppletManager.getRunningInstancesForUuid(MENU_APPLET) ?? []).some(applet => applet.menu === menu);
}

function patchMenus() {
    const proto = PopupMenu.PopupMenu.prototype;
    const patch = { live: true, base: proto.open };
    patch.open = function (animate) {
        return patch.live ? openMenu(this, animate, patch.base) : patch.base.call(this, animate);
    };
    proto.open = patch.open;
    menuPatch = patch;
}

function unpatchMenus() {
    if (!menuPatch)
        return;
    menuPatch.live = false;
    const proto = PopupMenu.PopupMenu.prototype;
    if (proto.open === menuPatch.open)
        proto.open = menuPatch.base;
    menuPatch = null;
}

function openMenu(menu, animate, open) {
    if (menu.isOpen || menu.actor.is_finalized())
        return open.call(menu, animate);
    const ms = menus.get(menu) ?? attachMenu(menu);
    buildMenuGlass(ms);
    if (!slideAxis(ms))
        return open.call(menu, animate);
    open.call(menu, false);
    if (menu.isOpen)
        slideIn(ms);
}

function attachMenu(menu) {
    const ms = { menu, ids: [], light: false, home: isHome(menu), glass: menuStyle().background === 'glass',
                 previews: menu.customStyleClass === 'grouped-window-list-thumbnail-menu' };
    menus.set(menu, ms);
    const on = (obj, name, fn) => ms.ids.push([obj, obj.connect(name, fn)]);
    on(menu.actor, 'destroy', () => {
        ms.dead = true;
        menus.delete(menu);
    });
    if (ms.glass) {
        ms.follow = () => ms.scene?.set_position(-menu.actor.x - menu.actor.translation_x, -menu.actor.y - menu.actor.translation_y);
        on(menu.actor, 'notify::x', ms.follow);
        on(menu.actor, 'notify::y', ms.follow);
        on(menu.actor, 'hide', () => dropMenuGlass(ms));
    }
    on(menu._boxWrapper, 'allocate', (actor, box, flags) => allocateMenu(ms, box, flags));
    on(menu, 'open-state-changed', (m, open) => open ? openedMenu(ms) : stopSlide(ms));
    for (const axis of ['translation-x', 'translation-y'])
        on(menu.actor, `notify::${axis}`, () => ms.slideUpdate?.());
    const classes = menu._updateStyleClassName;
    menu._updateStyleClassName = (...args) => {
        classes.apply(menu, args);
        styleMenu(ms);
    };
    const position = menu._calculatePosition;
    menu._calculatePosition = (...args) => placeMenu(ms, position.apply(menu, args));
    styleMenu(ms);
    return ms;
}

function buildMenuGlass(ms) {
    if (!ms.glass || ms.bg)
        return;
    createGlass(ms);
    ms.menu._boxWrapper.insert_child_at_index(ms.bg, 0);
    ms.follow();
}

function dropMenuGlass(ms) {
    ms.bg?.destroy();
    ms.bg = ms.scene = ms.effects = null;
}

function slideAxis(ms) {
    const panel = ms.home && panelOf(ms.menu);
    return panel ? (panel.is_vertical ? 'translation_x' : 'translation_y') : null;
}

function slideIn(ms) {
    const axis = slideAxis(ms);
    const actor = ms.menu.actor;
    const panel = panelOf(ms.menu);
    const monitor = Main.layoutManager.findMonitorForActor(ms.menu.sourceActor);
    const rect = { x: actor.x, y: actor.y, width: actor.width, height: actor.height };
    const edge = Lib.slideEdge(panel.panelPosition, monitor, { width: panel.actor.get_width(), height: panel.actor.get_height() },
        config.gap * global.ui_scale);
    actor.remove_transition(axis.replace('_', '-'));
    ms.slideUpdate = () => {
        actor.set_clip(...Lib.slideClip(panel.panelPosition, rect, edge, actor[axis]));
        ms.follow?.();
    };
    actor[axis] = Lib.slideStart(panel.panelPosition, rect, edge);
    actor.ease({
        [axis]: 0,
        duration: SLIDE_TIME,
        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        onStopped: finished => finished && stopSlide(ms),
    });
}

function stopSlide(ms) {
    const actor = ms.menu.actor;
    ms.slideUpdate = null;
    for (const axis of ['translation-x', 'translation-y'])
        actor.remove_transition(axis);
    actor.translation_x = actor.translation_y = 0;
    actor.remove_clip();
    ms.follow?.();
}

function detachMenu(ms) {
    ms.detached = true;
    if (ms.dead)
        return;
    const menu = ms.menu;
    ms.ids.forEach(([obj, id]) => obj.disconnect(id));
    dropMenuGlass(ms);
    ms.follow = null;
    stopSlide(ms);
    delete menu._updateStyleClassName;
    delete menu._calculatePosition;
    MENU_CLASSES.forEach(name => menu.actor.remove_style_class_name(name));
    if (highlights)
        menu.actor.remove_style_class_name(highlights.scope);
    previews(ms).forEach(bin => {
        bin.remove_effect_by_name('vitrin-round');
        bin.clip_to_allocation = false;
    });
    untag(menu.actor);
}

function styleMenu(ms) {
    if (ms.dead)
        return;
    const actor = ms.menu.actor;
    const glass = ms.glass;
    actor.add_style_class_name('vitrin-menu');
    if (highlights)
        actor.add_style_class_name(highlights.scope);
    glass ? actor.add_style_class_name('vitrin-menu-glass') : actor.remove_style_class_name('vitrin-menu-glass');
    const light = glass && menuStyle().adaptGlyphs && ms.light;
    light ? actor.add_style_class_name('vitrin-light') : actor.remove_style_class_name('vitrin-light');
}

function allocateMenu(ms, box, flags) {
    if (ms.effects) {
        const node = ms.menu.actor.get_theme_node();
        const inset = side => node.get_padding(side) + node.get_border_width(side);
        const [left, top, right, bottom] = [St.Side.LEFT, St.Side.TOP, St.Side.RIGHT, St.Side.BOTTOM].map(inset);
        const width = box.get_width() + left + right, height = box.get_height() + top + bottom;
        setGlass(ms, width, height, { x: 0, y: 0 }, { ...menuStyle(), shadow: 0 });
        placeChild(ms.bg, new Clutter.ActorBox({ x1: -left, y1: -top, x2: box.get_width() + right, y2: box.get_height() + bottom }), flags);
    }
    if (ms.previews)
        roundPreviews(ms);
}

function previews(ms) {
    const found = [];
    const walk = actor => actor.has_style_class_name?.('thumbnail') ? found.push(actor) : actor.get_children().forEach(walk);
    if (ms.previews)
        walk(ms.menu.box);
    return found;
}

function roundPreviews(ms) {
    const [mx, my] = ms.menu.actor.get_transformed_position();
    const outer = menuStyle().radius * global.ui_scale;
    for (const bin of previews(ms)) {
        const clone = bin.get_child();
        if (!clone)
            continue;
        let effect = bin.get_effect('vitrin-round');
        if (!effect) {
            effect = new RoundEffect({ name: 'vitrin-round' });
            bin.clip_to_allocation = true;
            bin.add_effect(effect);
        }
        const [cx, cy] = clone.get_transformed_position();
        const box = clone.get_allocation_box();
        effect.uniforms = {
            width: bin.width, height: bin.height, x: box.x1, y: box.y1, w: box.get_width(), h: box.get_height(),
            radius: Math.max(outer - Math.min(cx - mx, cy - my), outer / 4),
        };
    }
}

function placeMenu(ms, [x, y]) {
    const panel = panelOf(ms.menu);
    if (!panel)
        return [x, y];
    const monitor = Main.layoutManager.findMonitorForActor(ms.menu.sourceActor);
    const [, , width, height] = ms.menu.actor.get_preferred_size();
    const scale = global.ui_scale;
    const gap = config.gap * scale, side = config.sideMargin * scale;
    const inset = panel.is_vertical ? { x: gap, y: side } : { x: side, y: gap };
    return Lib.clampRect(x, y, width, height, monitor, inset);
}

function openedMenu(ms) {
    glyphs(ms.menu.actor);
    if (!ms.glass || !menuStyle().adaptGlyphs)
        return styleMenu(ms);
    const actor = ms.menu.actor;
    const [, , width, height] = actor.get_preferred_size();
    const points = [];
    for (let i = 0; i < MENU_SAMPLES; i++)
        for (let j = 0; j < MENU_SAMPLES; j++)
            points.push([Math.floor(actor.x + (i + 0.5) * width / MENU_SAMPLES), Math.floor(actor.y + (j + 0.5) * height / MENU_SAMPLES)]);
    pick(points, lums => {
        if (ms.detached || ms.dead)
            return;
        ms.light = Lib.isLight(ms.light, average(lums));
        styleMenu(ms);
    });
}

function backgroundActors() {
    return global.get_background_actors?.() ?? [global.background_actor];
}

function backdropActors() {
    const backgrounds = backgroundActors();
    const backdrop = actor => backgrounds.includes(actor) || actor instanceof Meta.WindowActor;
    return (global.window_group?.get_children() ?? []).flatMap(actor => backdrop(actor) ? [actor] : actor.get_children())
        .filter(backdrop);
}

function populate(scene) {
    const actors = backdropActors();
    const clones = new Map();
    for (const clone of scene.get_children()) {
        if (actors.includes(clone.source) && !clones.has(clone.source))
            clones.set(clone.source, clone);
        else
            clone.destroy();
    }
    actors.forEach((actor, i) => {
        let clone = clones.get(actor);
        if (!clone) {
            clone = new Clutter.Clone({ source: actor });
            clone.add_constraint(new Clutter.BindConstraint({ source: actor, coordinate: Clutter.BindCoordinate.POSITION }));
            actor.bind_property('visible', clone, 'visible', GObject.BindingFlags.SYNC_CREATE);
            scene.insert_child_at_index(clone, i);
        } else if (scene.get_child_at_index(i) !== clone) {
            scene.set_child_at_index(clone, i);
        }
    });
}

function forward(panel, event) {
    const actor = panel.actor;
    const type = event.type();
    if (event.get_source() !== actor || !FORWARDED.includes(type))
        return Clutter.EVENT_PROPAGATE;
    const [x, y] = actor.get_transformed_position();
    const [cx, cy] = Lib.clampToContent(...event.get_coords(), { x, y, width: actor.get_width(), height: actor.get_height() }, insets(panel));
    const target = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, cx, cy);
    if (!target || target === actor || !actor.contains(target))
        return Clutter.EVENT_PROPAGATE;
    if (type === Clutter.EventType.BUTTON_PRESS) {
        pending = { actor, target, button: event.get_button() };
        releaseId ||= global.stage.connect('captured-event', (stage, e) => release(e));
    }
    dispatch(actor, target, event);
    return Clutter.EVENT_STOP;
}

function release(event) {
    if (!pending || event.type() !== Clutter.EventType.BUTTON_RELEASE || event.get_button() !== pending.button)
        return Clutter.EVENT_PROPAGATE;
    const { actor, target } = pending;
    endRelease();
    dispatch(actor, target, event);
    return Clutter.EVENT_STOP;
}

function endRelease() {
    pending = null;
    if (releaseId)
        global.stage.disconnect(releaseId);
    releaseId = 0;
}

function dispatch(actor, target, event) {
    for (; target && target !== actor; target = target.get_parent())
        if (target.event(event, false))
            return;
}
