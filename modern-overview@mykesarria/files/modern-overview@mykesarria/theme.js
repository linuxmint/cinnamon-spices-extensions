"use strict";
// Adaptive theme engine: reads the GTK window theme (not the Cinnamon desktop
// theme) to resolve palette colors. Supports light/dark detection and provides
// a frosted-glass backdrop for light themes, dark shade for dark themes.
// Derived CSS strings are pre-computed once per theme change so that per-hover
// hover/focus updates reuse strings without color calculations. Context-menu
// containers separately preserve the size limits written by native PopupMenu.
const Clutter = imports.gi.Clutter;
const GObject = imports.gi.GObject;
const St = imports.gi.St;
const Gtk = imports.gi.Gtk;
const Main = imports.ui.main;
const Mainloop = imports.mainloop;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const Lifecycle = Extension.lifecycle;
const bindings = new Map();
const signals = [];
let probe = null;
let accentProbe = null;
let gtkBase = null;
let gtkEntry = null;
let gtkSelection = null;
let refreshId = 0;
// The Overview's: its wallpaper is dimmed on dark themes and veiled on light ones.
let onDarknessChange = null;
let reading = false;
// How far each shadow reaches beyond its control, in logical pixels: REACH in
// scripts/make-shadows.py.
const SHADOW_REACH = { entry: 23, switcher: 9, menu: 33, title: 9, close: 9 };
const rgb = (red, green, blue) => ({ red, green, blue, alpha: 255 });
const black = rgb(0, 0, 0), white = rgb(255, 255, 255);
const css = (color, alpha = 1) => `rgba(${color.red},${color.green},${color.blue},${alpha})`;
const mix = (a, b, amount) => rgb(Math.round(a.red + (b.red - a.red) * amount), Math.round(a.green + (b.green - a.green) * amount), Math.round(a.blue + (b.blue - a.blue) * amount));
function luminance(color) {
    const linear = (channel) => channel / 255 <= 0.04045 ? channel / 3294.6 : Math.pow((channel / 255 + 0.055) / 1.055, 2.4);
    return linear(color.red) * 0.2126 + linear(color.green) * 0.7152 + linear(color.blue) * 0.0722;
}
function contrast(a, b) {
    const first = luminance(a), second = luminance(b);
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}
function readable(background, preferred) {
    if (contrast(background, preferred) >= 4.5)
        return preferred;
    return contrast(background, white) > contrast(background, black) ? white : black;
}
function legible(background, preferred, target = 4.5) {
    if (contrast(background, preferred) >= target)
        return preferred;
    const endpoint = contrast(background, white) >= contrast(background, black) ? white : black;
    for (let step = 1; step <= 20; step++) {
        const candidate = mix(preferred, endpoint, step / 20);
        if (contrast(background, candidate) >= target)
            return candidate;
    }
    return endpoint;
}
function legibleOn(backgrounds, preferred, target = 4.5) {
    const minimum = (foreground) => Math.min(...backgrounds.map(background => contrast(background, foreground)));
    if (minimum(preferred) >= target)
        return preferred;
    const whiteMin = minimum(white), blackMin = minimum(black);
    const endpoint = whiteMin >= blackMin ? white : black;
    for (let step = 1; step <= 20; step++) {
        const candidate = mix(preferred, endpoint, step / 20);
        if (minimum(candidate) >= target)
            return candidate;
    }
    return endpoint;
}
// A quieter version of a text that is legible itself. Where it would be too
// faint it goes back toward that text, never past it to the other end: on the
// blue of Mint 27 black and white are equally legible, and a white title had a
// black description.
function softened(backgrounds, surface, text, amount) {
    for (let share = amount; share < 1; share += 0.02) {
        const candidate = mix(surface, text, share);
        if (backgrounds.every(background => contrast(background, candidate) >= 4.5))
            return candidate;
    }
    return text;
}
function focusColor(background, accent) {
    if (contrast(background, accent) >= 3)
        return accent;
    const target = readable(background, accent);
    for (let step = 1; step <= 10; step++) {
        const candidate = mix(accent, target, step / 10);
        if (contrast(background, candidate) >= 3)
            return candidate;
    }
    return target;
}
const defaultPalette = () => ({
    base: rgb(20, 23, 34), text: rgb(247, 248, 252),
    entry: rgb(20, 23, 34), entryText: rgb(247, 248, 252),
    accent: rgb(120, 174, 237), selectedText: rgb(255, 255, 255),
    isDark: true
});
let palette = defaultPalette();
const DARK_DIM = { brightness: 0.36, vignette: 0.25, veil: 0.85 };
let D = null;
function rebuildDerived() {
    const { base, text, entry, entryText, accent, selectedText, isDark } = palette;
    const d = {};
    d.textCss = css(text);
    d.selectedTextCss = css(selectedText);
    d.accentCss = css(accent);
    d.accentBorderCss = css(focusColor(base, accent), isDark ? 0.68 : 0.62);
    d.lineCss = css(mix(base, text, 0.15));
    let backdropSurfaces;
    if (isDark) {
        const bStart = mix(base, black, 0.40), bEnd = mix(base, black, 0.60);
        const flat = mix(bStart, bEnd, 0.5);
        d.backdrop = `background-color: ${css(bEnd, 0.92)}; background-gradient-direction: vertical; background-gradient-start: ${css(bStart, 0.78)}; background-gradient-end: ${css(bEnd, 0.92)};`;
        d.backdropLight = `background-color: ${css(flat, 0.86)}; background-gradient-direction: none;`;
        d.backdropOpaque = `background-color: ${css(flat)}; background-gradient-direction: none;`;
        // The settled dark backdrop is the dimmed wallpaper itself (see
        // backdropDim()); a bright one is lighter than every tinted surface.
        backdropSurfaces = [mix(black, bStart, 0.78), mix(white, bStart, 0.78), mix(black, bEnd, 0.92), mix(white, bEnd, 0.92),
            mix(black, white, DARK_DIM.brightness)];
    }
    else {
        // Near-white GTK bases previously produced an almost solid white
        // Overview. A modest neutral tint and more wallpaper transmission
        // preserve the light theme without washing out window silhouettes.
        const bStart = mix(base, black, 0.18), bEnd = mix(base, black, 0.23);
        const flat = mix(bStart, bEnd, 0.5);
        const startAlpha = 0.78, endAlpha = 0.86;
        d.backdrop = `background-color: ${css(bEnd, endAlpha)}; background-gradient-direction: vertical; background-gradient-start: ${css(bStart, startAlpha)}; background-gradient-end: ${css(bEnd, endAlpha)};`;
        d.backdropLight = `background-color: ${css(flat, 0.82)}; background-gradient-direction: none;`;
        d.backdropOpaque = `background-color: ${css(flat)}; background-gradient-direction: none;`;
        backdropSurfaces = [mix(black, bStart, startAlpha), mix(white, bStart, startAlpha),
            mix(black, bEnd, endAlpha), mix(white, bEnd, endAlpha)];
    }
    // Keep surfaces native to the GTK palette. A very small lift/drop creates
    // hierarchy without inventing a second color scheme or expensive effects.
    const surface = isDark ? mix(base, white, 0.055) : mix(base, black, 0.025);
    const raisedSurface = isDark ? mix(base, white, 0.075) : mix(base, black, 0.035);
    const switcherAlpha = isDark ? 0.90 : 0.88;
    const cardAlpha = isDark ? 0.96 : 0.95;
    const captionAlpha = isDark ? 0.94 : 0.93;
    const switcherSurfaces = backdropSurfaces.map(background => mix(background, surface, switcherAlpha));
    const cardSurfaces = backdropSurfaces.map(background => mix(background, raisedSurface, cardAlpha));
    const captionSurfaces = backdropSurfaces.map(background => mix(background, raisedSurface, captionAlpha));
    const gridText = legibleOn(backdropSurfaces, text);
    const switcherText = legibleOn(switcherSurfaces, text);
    const cardText = legibleOn(cardSurfaces, text);
    const captionText = legibleOn(captionSurfaces, text);
    d.root = `color: ${css(gridText)};`;
    const entryBorder = css(mix(entry, entryText, isDark ? 0.22 : 0.18), isDark ? 0.52 : 0.44);
    const entryHint = softened([entry], entry, entryText, isDark ? 0.72 : 0.68);
    d.entryNormal = `background-color: ${css(entry)}; color: ${css(entryText)}; border-color: ${entryBorder}; caret-color: ${css(entryText)}; selection-background-color: ${css(accent)}; selected-color: ${css(selectedText)};`;
    d.entryFocus = `background-color: ${css(entry)}; color: ${css(entryText)}; border-color: ${css(focusColor(entry, accent), isDark ? 0.74 : 0.68)}; caret-color: ${css(entryText)}; selection-background-color: ${css(accent)}; selected-color: ${css(selectedText)};`;
    d.entryHint = `color: ${css(entryHint)};`;
    const surfaceBorder = css(mix(surface, switcherText, isDark ? 0.16 : 0.12), isDark ? 0.52 : 0.44);
    const raisedBorder = css(mix(raisedSurface, cardText, isDark ? 0.16 : 0.12), isDark ? 0.56 : 0.46);
    d.switcher = `background-color: ${css(surface, switcherAlpha)}; color: ${css(switcherText)}; border-color: ${surfaceBorder};`;
    d.card = `background-color: ${css(raisedSurface, cardAlpha)}; color: ${css(cardText)}; border-color: ${raisedBorder};`;
    // Keep the identity container itself transparent so the app icon remains
    // visually free. Restore the old theme-derived raised surface only around
    // the title, where it improves scanning without creating a card behind the
    // icon.
    d.caption = `background-color: ${css(base, 0)}; color: ${css(captionText)}; border-color: ${css(base, 0)};`;
    d.captionTitleAttention = `background-color: ${css(accent)}; color: ${css(selectedText)}; border-color: ${css(focusColor(base, accent), isDark ? 0.68 : 0.62)};`;
    d.captionTitle = `background-color: ${css(raisedSurface, captionAlpha)}; color: ${css(captionText)}; border-color: ${raisedBorder};`;
    const viewHoverSurface = mix(surface, accent, isDark ? 0.12 : 0.09);
    const hoverText = legible(viewHoverSurface, switcherText);
    d.viewNormal = `color: ${css(switcherText)}; background-color: ${css(surface, 0)}; border-color: ${css(accent, 0)};`;
    d.viewHover = `color: ${css(hoverText)}; background-color: ${css(viewHoverSurface)}; border-color: ${css(accent, isDark ? 0.18 : 0.15)};`;
    d.viewSelected = `color: ${d.selectedTextCss}; background-color: ${d.accentCss}; border-color: ${d.accentBorderCss};`;
    const resultHoverSurface = mix(raisedSurface, accent, isDark ? 0.12 : 0.09);
    const resultHoverText = legible(resultHoverSurface, cardText);
    d.resultNormal = `color: ${css(cardText)}; background-color: ${css(raisedSurface, 0)}; border-color: ${css(accent, 0)};`;
    const softAccentBorder = css(accent, isDark ? 0.24 : 0.20);
    const appHoverAmount = isDark ? 0.14 : 0.11;
    const appHoverSurfaces = backdropSurfaces.map(background => mix(background, accent, appHoverAmount));
    const appHoverText = legibleOn(appHoverSurfaces, gridText);
    d.appNormal = `color: ${css(gridText)}; background-color: ${css(accent, 0)}; border-color: ${css(accent, 0)};`;
    d.appHover = `color: ${css(appHoverText)}; background-color: ${css(accent, appHoverAmount)}; border-color: ${softAccentBorder};`;
    d.appSelected = `color: ${d.selectedTextCss}; background-color: ${d.accentCss}; border-color: ${d.accentBorderCss};`;
    // Labels are styled directly because third-party Cinnamon themes can set
    // St.Label colors that override the color inherited from their button.
    d.appLabelNormal = `color: ${css(gridText)};`;
    d.appLabelHover = `color: ${css(appHoverText)};`;
    d.appLabelSelected = `color: ${d.selectedTextCss};`;
    d.resultLabelNormal = `color: ${css(cardText)};`;
    d.resultLabelHover = `color: ${css(resultHoverText)};`;
    d.resultLabelSelected = `color: ${d.selectedTextCss};`;
    d.descNormal = `color: ${css(softened(cardSurfaces, raisedSurface, cardText, 0.80))};`;
    d.descSelected = `color: ${css(softened([accent], accent, selectedText, 0.86))};`;
    d.descHover = `color: ${css(softened([resultHoverSurface], resultHoverSurface, resultHoverText, 0.80))};`;
    d.heading = `color: ${css(cardText)};`;
    const separatorColor = css(mix(raisedSurface, cardText, isDark ? 0.22 : 0.18), isDark ? 0.72 : 0.58);
    d.separator = `background-color: ${separatorColor};`;
    d.menuSeparator = `background-color: ${css(base, 0)}; -margin-horizontal: 0px; -gradient-height: 1px; -gradient-start: ${separatorColor}; -gradient-end: ${separatorColor};`;
    // Scrollbars sit on the backdrop (Apps) or on the results card. Desktop
    // themes color them for their own menus: Mint-Y-Dark's is 1.2:1 here.
    const scrollHandle = (backgrounds, amount, target) => `background-color: ${css(legibleOn(backgrounds, mix(backgrounds[0], legibleOn(backgrounds, text), amount), target))}; border: 0px solid ${css(base, 0)}; border-radius: 4px; border-image: none; background-image: none; background-gradient-direction: none;`;
    d.gridScroll = scrollHandle(backdropSurfaces, 0.42, 3);
    d.gridScrollHover = scrollHandle(backdropSurfaces, 0.68, 4.5);
    d.cardScroll = scrollHandle(cardSurfaces, 0.42, 3);
    d.cardScrollHover = scrollHandle(cardSurfaces, 0.68, 4.5);
    // The only mark of the window chosen with the keyboard, on the backdrop.
    d.windowBorder = `border-color: ${css(legibleOn(backdropSurfaces, accent, 3))};`;
    d.close = `background-color: ${css(raisedSurface, 0.96)}; color: ${css(captionText)}; border-color: ${css(focusColor(raisedSurface, accent), isDark ? 0.58 : 0.52)};`;
    // Native PopupMenu remains a single painted surface. It is opaque: menus
    // open over application names and window titles, which showed through.
    d.contextMenu = `background-color: ${css(base)}; color: ${d.textCss}; border-color: ${surfaceBorder};`;
    d.contextMenuFrame = `background-color: ${css(base, 0)}; border: 0px solid ${css(base, 0)}; border-radius: 0px; padding: 0px; box-shadow: none; background-image: none; border-image: none; background-gradient-direction: none;`;
    D = d;
}
function colorOr(value, fallback) {
    if (!value || ![value.red, value.green, value.blue, value.alpha].every(Number.isFinite) || value.alpha <= 0)
        return fallback;
    return rgb(Math.round(Math.max(0, Math.min(255, value.red))), Math.round(Math.max(0, Math.min(255, value.green))), Math.round(Math.max(0, Math.min(255, value.blue))));
}
function fromGtk(value) {
    if (!value || ![value.red, value.green, value.blue, value.alpha].every(Number.isFinite) || value.alpha <= 0)
        return null;
    return colorOr({ red: value.red * 255, green: value.green * 255, blue: value.blue * 255, alpha: value.alpha * 255 }, black);
}
function named(context, names, fallback) {
    for (const name of names) {
        try {
            const [found, value] = context.lookup_color(name);
            const color = found ? fromGtk(value) : null;
            if (color)
                return color;
        }
        catch (_) {
            // A broken alias in a third-party GTK theme must not mask the
            // remaining aliases or the other independent palette roles.
        }
    }
    return fallback;
}
function gtkFallback(context, state, foreground, fallback) {
    try {
        return fromGtk(foreground ? context.get_color(state) : context.get_background_color(state)) || fallback;
    }
    catch (_) {
        return fallback;
    }
}
function readPalette() {
    reading = true;
    try {
        readPaletteNow();
    }
    finally {
        // A failing GTK/St lookup must not block every later queueRefresh().
        reading = false;
    }
}
function readPaletteNow() {
    let next = defaultPalette();
    try {
        if (probe && accentProbe) {
            const node = probe.get_theme_node();
            next.base = colorOr(node.get_background_color(), next.base);
            next.text = colorOr(node.get_foreground_color(), next.text);
            next.accent = colorOr(accentProbe.get_theme_node().get_background_color(), next.accent);
            next.entry = next.base;
            next.entryText = next.text;
        }
    }
    catch (_) { }
    if (gtkBase && gtkEntry && gtkSelection) {
        const normal = Gtk.StateFlags.NORMAL, selected = Gtk.StateFlags.SELECTED;
        next.base = named(gtkBase, ['theme_bg_color', 'window_bg_color', 'bg_color'], gtkFallback(gtkBase, normal, false, next.base));
        next.text = named(gtkBase, ['theme_fg_color', 'window_fg_color', 'fg_color'], gtkFallback(gtkBase, normal, true, next.text));
        next.entry = named(gtkEntry, ['theme_base_color', 'view_bg_color', 'base_color'], gtkFallback(gtkEntry, normal, false, next.base));
        next.entryText = named(gtkEntry, ['theme_text_color', 'view_fg_color', 'text_color'], gtkFallback(gtkEntry, normal, true, next.text));
        next.accent = named(gtkSelection, ['accent_bg_color', 'theme_selected_bg_color', 'selected_bg_color'], gtkFallback(gtkSelection, selected, false, next.accent));
        next.selectedText = named(gtkSelection, ['accent_fg_color', 'theme_selected_fg_color', 'selected_fg_color'], gtkFallback(gtkSelection, selected, true, next.text));
    }
    next.text = readable(next.base, next.text);
    next.entryText = readable(next.entry, next.entryText);
    next.selectedText = readable(next.accent, next.selectedText);
    next.isDark = luminance(next.base) < 0.4;
    palette = next;
    rebuildDerived();
}
function apply(actor, binding) {
    if (!D)
        return;
    const d = D;
    const prefs = Extension.constants.preferences;
    const selected = binding.state === 'selected', hovered = binding.state === 'hover';
    let style = '';
    switch (binding.role) {
        case 'root':
            style = d.root;
            break;
        case 'backdrop':
            style = prefs.lightweight ? d.backdropLight : d.backdrop;
            break;
        case 'backdropOpaque':
            style = d.backdropOpaque;
            break;
        case 'entry':
            style = selected ? d.entryFocus : d.entryNormal;
            break;
        case 'entryHint':
            style = d.entryHint;
            break;
        case 'switcher':
            style = d.switcher;
            break;
        case 'card':
            style = d.card;
            break;
        case 'caption':
            style = d.caption;
            break;
        case 'captionTitle':
            style = selected ? d.captionTitleAttention : d.captionTitle;
            break;
        case 'contextMenu':
            style = d.contextMenu;
            break;
        case 'contextMenuFrame': {
            // setMaxHeight() replaces the actor's inline style when the native
            // menu opens. Keep those bounds through color updates and restore
            // the palette after that write, without overriding native geometry.
            const current = actor.get_style() || '';
            const limits = current.match(/max-(?:height|width)\s*:\s*[0-9.]+px\s*;/g);
            style = (limits ? limits.join(' ') + ' ' : '') + d.contextMenuFrame;
            if (current === style) {
                binding.style = style;
                return;
            }
            break;
        }
        case 'viewButton':
            style = selected ? d.viewSelected : hovered ? d.viewHover : d.viewNormal;
            break;
        case 'result':
            style = selected ? d.viewSelected : hovered ? d.viewHover : d.resultNormal;
            break;
        case 'app':
            style = selected ? d.appSelected : hovered ? d.appHover : d.appNormal;
            break;
        case 'appLabel': {
            const ownerState = bindings.get(binding.owner || actor)?.state || 'normal';
            style = ownerState === 'selected' ? d.appLabelSelected :
                ownerState === 'hover' ? d.appLabelHover : d.appLabelNormal;
            break;
        }
        case 'resultLabel': {
            const ownerBinding = bindings.get(binding.owner || actor);
            const ownerState = ownerBinding?.state || 'normal';
            style = ownerState === 'selected' ? d.resultLabelSelected :
                ownerState === 'hover' ? d.resultLabelHover :
                    ownerBinding?.role === 'viewButton' ? d.heading : d.resultLabelNormal;
            break;
        }
        case 'description': {
            if (!binding.owner) {
                style = d.descNormal;
                break;
            }
            const ownerBinding = bindings.get(binding.owner);
            const ownerState = ownerBinding ? ownerBinding.state : 'normal';
            if (ownerState === 'normal') {
                style = d.descNormal;
            }
            else if (ownerState === 'selected') {
                style = d.descSelected;
            }
            else {
                style = d.descHover;
            }
            break;
        }
        case 'heading':
            style = d.heading;
            break;
        case 'separator':
            style = d.separator;
            break;
        case 'menuSeparator':
            style = d.menuSeparator;
            break;
        case 'windowBorder':
            style = d.windowBorder;
            break;
        case 'gridScroll':
            style = hovered ? d.gridScrollHover : d.gridScroll;
            break;
        case 'cardScroll':
            style = hovered ? d.cardScrollHover : d.cardScroll;
            break;
        case 'close':
            style = d.close;
            break;
        case 'shadow':
            style = !prefs.animations || prefs.lightweight ? 'border-image: none;' : '';
            break;
    }
    if (binding.style === style && binding.role !== 'contextMenuFrame')
        return;
    binding.style = style;
    actor.set_style(style || null);
}
function queueRefresh() {
    if (!probe || refreshId || reading)
        return;
    refreshId = Mainloop.idle_add(() => {
        refreshId = 0;
        const wasDark = palette.isDark;
        readPalette();
        for (const [actor, binding] of bindings) {
            if (!actor.is_finalized?.())
                apply(actor, binding);
        }
        if (palette.isDark !== wasDark)
            onDarknessChange?.();
        return false;
    });
}
function listen(emitter, name) {
    signals.push({ emitter, id: emitter.connect(name, queueRefresh) });
}
function createGtkContext(type, name, parent = null) {
    const path = new Gtk.WidgetPath();
    path.append_type(type);
    path.iter_set_object_name(-1, name);
    path.iter_add_class(-1, name === 'window' ? 'background' : name);
    const context = new Gtk.StyleContext();
    context.set_path(path);
    if (parent)
        context.set_parent(parent);
    return context;
}
// The rows of the menus of applications, search results and windows.
var bindMenuRow = function bindMenuRow(item) {
    bind(item.actor, 'viewButton');
    bind(item.label, 'resultLabel', false, item.actor);
    // PopupBaseMenuItem owns hover/keyboard selection and emits this for
    // both. Follow it for top-level actions and nested window items alike.
    item.connect('active-changed', (_item, active) => {
        bind(item.actor, 'viewButton', active ? 'hover' : 'normal');
        bind(item.label, 'resultLabel', false, item.actor);
    });
};
var bindMenuSeparator = function bindMenuSeparator(item) {
    // The visible separator is PopupSeparatorMenuItem._drawingArea. Its
    // parent is a normal menu row, so styling that parent painted a broad
    // strip on themes with popup-menu-item backgrounds.
    item.actor.add_style_class_name('overview-app-context-separator-row');
    const drawingArea = item.actor.get_children().find(child => (child.style_class || '').indexOf('popup-separator-menu-item') !== -1);
    if (drawingArea)
        bind(drawingArea, 'menuSeparator');
};
var initialize = function initialize(retryGtk = false) {
    if (probe && (!retryGtk || gtkBase))
        return;
    if (!probe) {
        probe = new St.BoxLayout({ style_class: 'menu popup-menu-content', opacity: 0,
            reactive: false, can_focus: false, width: 0, height: 0, clip_to_allocation: true });
        accentProbe = new St.Widget({ style_class: 'appmenu-application-button-selected selected', reactive: false });
        accentProbe.add_style_pseudo_class('active');
        probe.add_actor(accentProbe);
        Main.uiGroup.add_actor(probe);
        listen(St.ThemeContext.get_for_stage(global.stage), 'changed');
    }
    const signalStart = signals.length;
    try {
        const settings = Gtk.Settings.get_default();
        if (settings && Gtk.WidgetPath && Gtk.StyleContext) {
            gtkBase = createGtkContext(Gtk.Window.$gtype, 'window');
            gtkEntry = createGtkContext(Gtk.Entry.$gtype, 'entry', gtkBase);
            gtkSelection = createGtkContext(Gtk.TreeView.$gtype, 'treeview', gtkBase);
            gtkSelection.add_class('view');
            gtkSelection.set_state(Gtk.StateFlags.SELECTED);
            for (const property of ['gtk-theme-name', 'gtk-application-prefer-dark-theme', 'gtk-color-scheme'])
                listen(settings, `notify::${property}`);
            listen(gtkBase, 'changed');
            // Custom GTK themes can invalidate entry/selection nodes without
            // changing the window node. Keep their palette roles in sync too.
            listen(gtkEntry, 'changed');
            listen(gtkSelection, 'changed');
        }
    }
    catch (_) {
        for (const { emitter, id } of signals.splice(signalStart))
            Lifecycle.disconnect(emitter, id);
        gtkBase = null;
        gtkEntry = null;
        gtkSelection = null;
    }
    readPalette();
    for (const [actor, binding] of bindings)
        apply(actor, binding);
};
var bind = function bind(actor, role, state = false, owner = null) {
    initialize();
    let binding = bindings.get(actor);
    if (!binding) {
        binding = { role, state: 'normal', owner, style: '', styleId: 0, destroyId: actor.connect('destroy', () => {
                const current = bindings.get(actor);
                if (current?.styleId)
                    actor.disconnect(current.styleId);
                bindings.delete(actor);
            }) };
        bindings.set(actor, binding);
    }
    binding.role = role;
    binding.state = state === true ? 'selected' : state === false ? 'normal' : state;
    binding.owner = owner;
    if (role === 'contextMenuFrame' && !binding.styleId) {
        const currentBinding = binding;
        binding.styleId = actor.connect('notify::style', () => apply(actor, currentBinding));
    }
    apply(actor, binding);
};
// The handle of a scroll view's vertical bar, colored for its background.
var bindScrollBar = function bindScrollBar(scrollView, role) {
    const bar = scrollView.get_vscroll_bar();
    const handle = bar?.get_children?.().find(child => child.name === 'vhandle' || child.name === 'hhandle');
    if (!handle)
        return;
    const sync = () => bind(handle, role, handle.hover ? 'hover' : 'normal');
    handle.connect('notify::hover', sync);
    sync();
};
var refresh = function refresh() {
    for (const [actor, binding] of bindings) {
        if (!actor.is_finalized?.())
            apply(actor, binding);
    }
};
// Window Overview darkens the wallpaper in its own shader while windows move
// (no translucent layer), then fades the theme tint in once they settle. A
// shader can only darken: light themes keep the wallpaper as is until the
// light veil arrives.
// `veil` is the tint's mean opacity, used to trade dim for tint at constant
// average brightness.
var backdropDim = function backdropDim() {
    initialize();
    return palette.isDark ? DARK_DIM : { brightness: 1, vignette: 0, veil: 0.82 };
};
var watchDarkness = function watchDarkness(callback) {
    onDarknessChange = callback;
};
var release = function release() {
    onDarknessChange = null;
    if (refreshId)
        Lifecycle.removeSource(refreshId);
    for (const { emitter, id } of signals)
        Lifecycle.disconnect(emitter, id);
    signals.length = 0;
    refreshId = 0;
    gtkEntry = null;
    gtkSelection = null;
    gtkBase = null;
    for (const [actor, binding] of bindings) {
        Lifecycle.disconnect(actor, binding.destroyId);
        if (binding.styleId)
            Lifecycle.disconnect(actor, binding.styleId);
    }
    bindings.clear();
    Lifecycle.destroy(probe);
    probe = null;
    accentProbe = null;
    palette = defaultPalette();
    D = null;
};
// St resolves the style of an unmapped actor late, and an St.Icon requests its
// texture from that style: on Mint 27 the first Apps opening spent 115 ms
// there, decoding every icon of the first page. Resolving it while the grid is
// hidden moves that work to the idle steps that build the rows (about 0.7 ms
// per cold icon). Until it is resolved, text also measures with the default
// font: call this before measuring something not on screen yet.
var ensureStyles = function ensureStyles(actor, depth = 0) {
    if (!actor || depth > 3)
        return;
    try {
        actor.ensure_style?.();
    }
    catch (e) {
        return;
    }
    for (const child of actor.get_children?.() ?? [])
        ensureStyles(child, depth + 1);
};
// The shadow of a control, a sibling that follows its geometry. The control
// needs a size of its own: one stretched by its layout is allocated after its
// shadow, which would follow the natural size instead.
// Not a CSS box-shadow: St blurs one on the CPU again on the first paint after
// every map and every new size, in one frame. On an AMD A10 that was 10 ms for
// the view switcher, 55 ms for a menu and 130 ms for the results card (whose
// clip then hid it). An image in nine parts costs the same at every size and
// its texture outlives unmapping.
var addShadow = function addShadow(control, kind, group) {
    const { px } = Extension.constants;
    const { X, Y, WIDTH, HEIGHT } = Clutter.BindCoordinate;
    const shadow = new St.Widget({ reactive: false });
    // Asks for no room of its own: the constraints give it its size.
    shadow.set_size(0, 0);
    const constraints = [X, Y, WIDTH, HEIGHT].map(coordinate => new Clutter.BindConstraint({ source: control, coordinate }));
    for (const constraint of constraints)
        shadow.add_constraint(constraint);
    let scale = 0;
    const fit = () => {
        if (scale === px(1) || shadow.is_finalized?.())
            return;
        scale = px(1);
        const reach = px(SHADOW_REACH[kind]);
        [-reach, -reach, 2 * reach, 2 * reach].forEach((offset, index) => constraints[index].set_offset(offset));
        shadow.set_style_class_name(`cmo-shadow-${kind}${scale > 1 ? '-2x' : ''}`);
    };
    fit();
    // St restyles everything when the interface scale changes.
    control.connect('style-changed', fit);
    for (const property of ['opacity', 'translation-y', 'visible'])
        control.bind_property(property, shadow, property, GObject.BindingFlags.SYNC_CREATE);
    if (control.get_parent() === group)
        group.insert_child_below(shadow, control);
    else
        group.add_actor(shadow);
    control.connect('destroy', () => Lifecycle.destroy(shadow));
    bind(shadow, 'shadow');
    return shadow;
};
// Opening a menu raises it above everything in its group, its shadow included.
var addMenuShadow = function addMenuShadow(menu) {
    const group = Main.uiGroup, shadow = addShadow(menu.actor, 'menu', group);
    menu.connect('open-state-changed', (_menu, open) => {
        if (open && !shadow.is_finalized?.())
            group.set_child_below_sibling(shadow, menu.actor);
    });
};
