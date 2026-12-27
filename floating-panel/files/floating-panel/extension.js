// SPDX-FileCopyrightText: 2026 kingbonj and contributors
// SPDX-License-Identifier: GPL-3.0-or-later

'use strict';

const { Clutter, GLib, Meta, St } = imports.gi;
const Gettext = imports.gettext;
const { SignalManager } = imports.misc.signalManager;
const Main = imports.ui.main;
const { PanelLoc } = imports.ui.panel;
const { PopupIconMenuItem, PopupSwitchMenuItem } = imports.ui.popupMenu;
const { ExtensionSettings } = imports.ui.settings;
const Util = imports.misc.util;

const STYLE_CLASS = 'floating-panel-enabled';
const START_BUTTON_CLASS = 'menu-cinnamon-org-applet';
const EDGE_START_CLASS = 'floating-panel-start-at-edge';
const FLOATING_PANELS = 'floating-panels';
const DEFAULT_RADIUS = 11;
const OPPOSITE_EDGE = {
    [PanelLoc.top]: PanelLoc.bottom,
    [PanelLoc.bottom]: PanelLoc.top,
    [PanelLoc.left]: PanelLoc.right,
    [PanelLoc.right]: PanelLoc.left,
};
const GRADIENTS = {
    [St.GradientType.VERTICAL]: 'vertical',
    [St.GradientType.HORIZONTAL]: 'horizontal',
    [St.GradientType.RADIAL]: 'radial',
};

let metadata;
let controller;

function _(text) {
    return Gettext.dgettext(metadata.uuid, text);
}

// Cinnamon tests the panel's unshifted allocation. Correct its two geometry
// decisions only on the affected instance, keeping its reveal strip, menus,
// delays, animation and existing focus-window signal handlers.
class FloatingAutoHide {
    constructor(panel) {
        this.panel = panel;
        this.gapWatch = 0;
        this.overrides = [];
    }

    active() {
        return this.panel && !this.panel._destroyed && this.panel.monitor && this.panel.isHideable();
    }

    override(name, callback) {
        const panel = this.panel;
        const original = panel[name];
        const own = Object.prototype.hasOwnProperty.call(panel, name);
        const wrapper = () => {
            if (!this.active())
                return original.call(panel);
            return callback(original);
        };
        panel[name] = wrapper;
        this.overrides.push(() => {
            // Another extension may have wrapped this method since we did.
            if (panel[name] !== wrapper)
                return;
            if (own)
                panel[name] = original;
            else
                delete panel[name];
        });
    }

    update(gap) {
        this.gap = gap;
        if (!this.overrides.length) {
            this.override('_mouseOnPanel', () => {
                this.panel.actor.sync_hover();
                const location = this.pointerLocation();
                if (location === 'gap')
                    this.watchGap();
                return location !== 'outside';
            });
            this.override('_queueShowHidePanel', original => {
                if (this.panel._autohideSettings === 'intel')
                    this.checkWindowOverlap();
                return original.call(this.panel);
            });
        }
        this.panel._updatePanelVisibility();
    }

    pointerLocation() {
        const { actor, monitor, panelPosition: side } = this.panel;
        const [x, y] = global.get_pointer();
        if (x < monitor.x || x >= monitor.x + monitor.width ||
            y < monitor.y || y >= monitor.y + monitor.height)
            return 'outside';

        const left = actor.x + actor.translation_x;
        const top = actor.y + actor.translation_y;
        const right = left + actor.get_width();
        const bottom = top + actor.get_height();
        if (x >= left && x < right && y >= top && y < bottom)
            return 'panel';

        // While hidden only the native one-pixel strip can reveal the panel.
        if (!this.panel._hidden) {
            if (this.panel.is_vertical) {
                if (y >= top && y < bottom && (side === PanelLoc.left ? x < left : x >= right))
                    return 'gap';
            } else if (x >= left && x < right && (side === PanelLoc.top ? y < top : y >= bottom)) {
                return 'gap';
            }
        }
        return 'outside';
    }

    watchGap() {
        // The gap must remain click-through, so it cannot emit a leave event.
        // Watch only during the crossing, including an exit around either end.
        if (this.gapWatch)
            return;
        this.gapWatch = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 125, () => {
            // Older Cinnamon releases can detach a panel before destroying
            // its actor, while the idle refresh is still pending.
            const location = this.active() ? this.pointerLocation() : null;
            if (location === 'gap')
                return GLib.SOURCE_CONTINUE;
            this.gapWatch = 0;
            if (location === 'outside')
                this.panel._updatePanelVisibility();
            return GLib.SOURCE_REMOVE;
        });
    }

    checkWindowOverlap() {
        const panel = this.panel;
        const window = global.display.focus_window;
        if (!window || window.get_window_type() === Meta.WindowType.DESKTOP ||
            window.get_monitor() !== panel.monitorIndex || panel._mouseEntered ||
            panel._panelEditMode || panel._highlighted || panel._peeking ||
            panel._panelHasOpenMenus() || Main.chromeRaiseManager?.isPanelRaised(panel))
            return;

        // Project the fully shown position even while hidden or sliding.
        const { actor, monitor, panelPosition: side } = panel;
        const width = actor.get_width();
        const height = actor.get_height();
        let x = actor.x;
        let y = actor.y;
        switch (side) {
            case PanelLoc.top: y = monitor.y + this.gap; break;
            case PanelLoc.bottom: y = monitor.y + monitor.height - this.gap - height; break;
            case PanelLoc.left: x = monitor.x + this.gap; break;
            case PanelLoc.right: x = monitor.x + monitor.width - this.gap - width; break;
        }
        const frame = window.get_frame_rect();
        panel._shouldShow = x >= frame.x + frame.width || x + width <= frame.x ||
            y >= frame.y + frame.height || y + height <= frame.y;
    }

    destroy() {
        if (this.gapWatch) {
            GLib.source_remove(this.gapWatch);
            this.gapWatch = 0;
        }
        for (const restore of this.overrides)
            restore();
        this.panel = null;
    }
}

class PanelControl {
    constructor(panel, owner) {
        this.panel = panel;
        this.actor = panel.actor;
        this.owner = owner;
        this.menu = null;
        this.menuItem = null;
        this.settingsItem = null;
        this.floating = false;
        this.autoHide = null;
        this.reservation = null;
        this.style = null;
        this.themeBackground = null;
        this.start = null;
        this.signals = new SignalManager(null);
    }

    connect() {
        this.signals.connect(this.actor, 'notify::allocation', () => {
            this.position();
            if (this.floating && this.panel.monitor && !this.panel._destroyed)
                this.updateReservation();
        });
        this.signals.connect(this.actor, 'notify::x', () => this.position());
        this.signals.connect(this.actor, 'notify::y', () => this.position());
        this.signals.connect(this.actor, 'destroy', () => {
            this.releaseAutoHide();
            this.restoreStart();
            this.releaseReservation();
            this.owner.controls.delete(this.panel);
        });
    }

    refresh(enabled) {
        const menu = this.panel._context_menu;
        if (menu !== this.menu) {
            this.restoreMenuPosition();
            this.menuItem?.destroy();
            this.settingsItem?.destroy();
            this.menu = menu;
            this.menuY = menu.actor.translation_y;
            this.menuItem = new PopupSwitchMenuItem(_('Floating panel'), enabled);
            this.menuItem.connect('destroy', () => { this.menuItem = null; });
            this.menuItem.connect('toggled', (_item, state) => {
                menu.close(false);
                this.owner.toggle(this.panel.panelId, state);
            });
            menu.addMenuItem(this.menuItem, 4);
            this.settingsItem = new PopupIconMenuItem(_('Floating Panel Settings'), 'xsi-cog', St.IconType.SYMBOLIC);
            this.settingsItem.connect('destroy', () => { this.settingsItem = null; });
            this.settingsItem.connect('activate', () => Util.spawn(['xlet-settings', 'extension', metadata.uuid]));
            menu.addMenuItem(this.settingsItem, 5);
        }
        this.menuItem.setToggleState(enabled);

        if (enabled) {
            if (!this.floating) {
                this.originalStyle = this.actor.get_style();
                this.originalX = this.actor.translation_x;
                this.originalY = this.actor.translation_y;
                this.floating = true;
                this.actor.add_style_class_name(STYLE_CLASS);
            }
            this.applyAppearance();
            this.position();
            this.updateReservation();
            const gap = Math.round(this.owner.edgePadding(this.panel.panelPosition) * global.ui_scale);
            if (this.panel.isHideable() && gap > 0) {
                if (!this.autoHide)
                    this.autoHide = new FloatingAutoHide(this.panel);
                this.autoHide.update(gap);
            } else {
                this.releaseAutoHide();
            }
        } else if (this.floating) {
            this.restorePanel();
        }
    }

    applyAppearance() {
        let margins;
        if (this.panel.is_vertical) {
            margins = `margin-top: ${this.owner.edgePadding(PanelLoc.top)}px; ` +
                `margin-bottom: ${this.owner.edgePadding(PanelLoc.bottom)}px;`;
        } else {
            // The side panels occupy these corners even when the top or bottom
            // panel leaves a gap to the edge of the screen.
            const inset = side => {
                const neighbour = Main.panelManager.getPanel(this.panel.monitorIndex, side);
                const padding = this.owner.edgePadding(side);
                if (!neighbour)
                    return padding;
                const gap = this.owner.floatingPanels.includes(neighbour.panelId) ? padding : 0;
                return padding + Math.ceil(neighbour.actor.get_width() / global.ui_scale) + gap;
            };
            margins = `margin-left: ${inset(PanelLoc.left)}px; margin-right: ${inset(PanelLoc.right)}px;`;
        }
        // Set the geometry and corners together so they apply even before
        // Cinnamon has loaded the extension stylesheet into the current theme.
        const { radiusLeft, radiusRight, useThemeTransparency } = this.owner;
        const corners = `border-radius: ${radiusLeft}px ${radiusRight}px ${radiusRight}px ${radiusLeft}px;`;
        const shadow = 'box-shadow: 0 3px 9px rgba(0, 0, 0, 0.23);';
        const customCorners = radiusLeft !== DEFAULT_RADIUS || radiusRight !== DEFAULT_RADIUS;
        const background = !useThemeTransparency || customCorners ? this.backgroundStyle() : '';
        if (useThemeTransparency && !customCorners)
            this.themeBackground = null;
        const style = `${margins} ${corners} ${shadow} ${background}`;
        if (this.style !== style) {
            this.style = style;
            const original = this.originalStyle?.trim();
            this.actor.set_style(original ? `${original.replace(/;$/, '')}; ${style}` : style);
        }
    }

    backgroundStyle() {
        if (this.themeBackground?.side !== this.panel.panelPosition) {
            // Sample the theme without our own override, including after a
            // theme switch while custom transparency is active.
            this.actor.set_style(this.originalStyle);
            this.style = null;
            const node = this.actor.get_theme_node();
            const [gradient, start, end] = node.get_background_gradient();
            const [hasColor] = node.lookup_color('background-color', false);
            const color = node.get_background_color();
            const ink = node.get_foreground_color();
            const fallback = (ink.red + ink.green + ink.blue) / 3 > 127 ? 24 : 240;
            this.themeBackground = {
                side: this.panel.panelPosition,
                gradient: GRADIENTS[gradient], start, end,
                color: hasColor || color.alpha ? color : { red: fallback, green: fallback, blue: fallback, alpha: 255 },
                image: Boolean(node.get_background_image()),
                borderImage: Boolean(node.get_border_image()),
            };
        }

        const { gradient, start, end, color, image, borderImage } = this.themeBackground;
        if (this.owner.useThemeTransparency && !borderImage)
            return '';
        const rgba = ({ red, green, blue, alpha }) => {
            const opacity = this.owner.useThemeTransparency ? alpha / 255 : 1 - this.owner.transparency / 100;
            return `rgba(${red}, ${green}, ${blue}, ${opacity})`;
        };
        // Image-backed themes use their underlying colour or gradient when
        // overridden, leaving the panel's applets and text untouched.
        const images = image || borderImage ? ' background-image: none; border-image: none;' : '';
        if (gradient) {
            return `background-gradient-direction: ${gradient}; background-gradient-start: ${rgba(start)}; ` +
                `background-gradient-end: ${rgba(end)};${images}`;
        }
        return `background-color: ${rgba(color)};${images}`;
    }

    position() {
        if (!this.floating || !this.panel.monitor || this.panel._destroyed)
            return;

        const { actor, panel } = this;
        const { monitor, panelPosition: side, is_vertical: vertical } = panel;
        const leading = side === PanelLoc.top || side === PanelLoc.left;
        const coordinate = vertical ? actor.x : actor.y;
        const thickness = vertical ? actor.get_width() : actor.get_height();
        const edge = vertical ? monitor.x : monitor.y;
        const span = vertical ? monitor.width : monitor.height;
        const exposed = leading ? coordinate + thickness - edge : edge + span - coordinate;
        // Follow Cinnamon's slide, leaving its one-pixel reveal strip on the
        // screen edge when fully hidden.
        const fraction = Math.max(0, Math.min(1, (exposed - 1) / Math.max(1, thickness - 1)));
        // On the bottom and right the last pointer coordinate lands exactly
        // on the actor boundary. Clutter can miss that hit after projection.
        // Keep it just inside, without changing the rounded one-pixel region.
        const offset = !leading && exposed === 1 ? -0.125 :
            Math.round(this.owner.edgePadding(side) * global.ui_scale * fraction) * (leading ? 1 : -1);
        const x = this.originalX + (vertical ? offset : 0);
        const y = this.originalY + (vertical ? 0 : offset);
        if (actor.translation_x !== x || actor.translation_y !== y) {
            actor.set_translation(x, y, actor.translation_z);
            Main.layoutManager.updateChrome();
        }
        // Cinnamon anchors bottom context menus to the unshifted work area.
        // Move this menu with the panel so its last row stays visible.
        if (side === PanelLoc.bottom && this.menu && !this.menu.actor.is_finalized())
            this.menu.actor.translation_y = this.menuY + offset;
        this.updateStart();
        this.positionStartMenu();
    }

    updateStart() {
        const { _leftBox: left, _centerBox: center, _rightBox: right } = this.panel;
        const button = [left, center, right].flatMap(box => box.get_children())
            .find(actor => actor.has_style_class_name?.(START_BUTTON_CLASS));
        const menu = button?._delegate?.menu?.actor;
        if (button !== this.start?.button || menu !== this.start?.menu) {
            this.restoreStart();
            if (menu) {
                this.start = {
                    button, menu, zone: left, originalStyle: button.get_style(), edgeStyle: null,
                    x: menu.translation_x, y: menu.translation_y,
                    menuSignals: ['notify::allocation', 'notify::visible']
                        .map(signal => menu.connect(signal, () => this.positionStartMenu())),
                };
            }
        }
        if (!this.start)
            return;

        // Themes can opt in to joining Start to the curve at the panel's end.
        const [attach, cap] = button.get_theme_node().lookup_length('-floating-start-cap-radius', false);
        const atEdge = attach && button === left.get_first_child();
        let edgeStyle = null;
        if (atEdge) {
            const { radiusLeft, radiusRight } = this.owner;
            const inner = cap / global.ui_scale;
            const corners = this.panel.is_vertical ? [radiusLeft, radiusRight, inner, inner] :
                (left.get_text_direction() === St.TextDirection.RTL ?
                    [inner, radiusRight, radiusRight, inner] : [radiusLeft, inner, inner, radiusLeft]);
            edgeStyle = `border-radius: ${corners.map(radius => `${radius}px`).join(' ')};`;
        }
        if (edgeStyle !== this.start.edgeStyle) {
            this.start.edgeStyle = edgeStyle;
            if (edgeStyle)
                left.add_style_class_name(EDGE_START_CLASS);
            else
                left.remove_style_class_name(EDGE_START_CLASS);
            const original = this.start.originalStyle;
            button.set_style(edgeStyle && original ? `${original.replace(/;\s*$/, '')}; ${edgeStyle}` : edgeStyle ?? original);
        }
    }

    positionStartMenu() {
        if (!this.start || this.start.menu.is_finalized())
            return;
        const { menu, x, y, edgeStyle } = this.start;
        let menuX = x;
        let menuY = y;
        if (this.panel.panelPosition === PanelLoc.bottom) {
            // Cinnamon positions bottom popups using the monitor edge and the
            // panel height. Apply the same displacement as the floating panel.
            menuY += this.actor.translation_y - this.originalY;
            if (edgeStyle && menu.visible) {
                const [panelX] = this.actor.get_transformed_position();
                const [panelWidth] = this.actor.get_transformed_size();
                if (menu.width <= panelWidth) {
                    const menuRight = panelX + panelWidth - menu.width;
                    menuX = Math.round(Math.max(panelX, Math.min(menu.x + x, menuRight)) - menu.x);
                }
            }
        }
        if (menu.translation_x !== menuX || menu.translation_y !== menuY)
            menu.set_translation(menuX, menuY, menu.translation_z);
    }

    restoreStart() {
        if (!this.start)
            return;
        const { button, menu, zone, menuSignals, originalStyle, edgeStyle, x, y } = this.start;
        this.start = null;
        if (!menu.is_finalized()) {
            for (const signal of menuSignals)
                menu.disconnect(signal);
            menu.set_translation(x, y, menu.translation_z);
        }
        if (edgeStyle && !button.is_finalized())
            button.set_style(originalStyle);
        if (edgeStyle && !zone.is_finalized())
            zone.remove_style_class_name(EDGE_START_CLASS);
    }

    restoreMenuPosition() {
        if (this.menu && !this.menu.actor.is_finalized())
            this.menu.actor.translation_y = this.menuY;
    }

    updateReservation() {
        if (this.panel.isHideable()) {
            this.releaseReservation();
            return;
        }
        const { monitor, panelPosition: side, is_vertical: vertical } = this.panel;
        const outerGap = Math.round(this.owner.edgePadding(side) * global.ui_scale);
        const innerGap = Math.round(this.owner.edgePadding(OPPOSITE_EDGE[side]) * global.ui_scale);
        const thickness = (vertical ? this.actor.get_width() : this.actor.get_height()) + outerGap + innerGap;
        const x = side === PanelLoc.right ? monitor.x + monitor.width - thickness : monitor.x;
        const y = side === PanelLoc.bottom ? monitor.y + monitor.height - thickness : monitor.y;
        if (!this.reservation) {
            this.reservation = new Clutter.Actor({ name: 'floating-panel-strut', reactive: false });
            // Reserve the panel and both gaps without blocking clicks in them.
            Main.layoutManager.addChrome(this.reservation, { affectsStruts: true, affectsInputRegion: false });
        }
        this.reservation.set_position(x, y);
        this.reservation.set_size(vertical ? thickness : monitor.width, vertical ? monitor.height : thickness);
    }

    releaseReservation() {
        if (this.reservation) {
            Main.layoutManager.removeChrome(this.reservation);
            this.reservation.destroy();
            this.reservation = null;
        }
    }

    releaseAutoHide() {
        if (this.autoHide) {
            this.autoHide.destroy();
            this.autoHide = null;
            if (!this.panel._destroyed && this.panel.monitor)
                this.panel._updatePanelVisibility();
        }
    }

    restorePanel() {
        this.floating = false;
        this.style = null;
        this.themeBackground = null;
        this.actor.remove_style_class_name(STYLE_CLASS);
        this.actor.set_style(this.originalStyle);
        this.actor.set_translation(this.originalX, this.originalY, this.actor.translation_z);
        this.releaseAutoHide();
        this.restoreStart();
        this.restoreMenuPosition();
        this.releaseReservation();
        Main.layoutManager.updateChrome();
    }

    destroy() {
        this.signals.disconnectAllSignals();
        if (this.floating && !this.panel._destroyed)
            this.restorePanel();
        else {
            this.releaseAutoHide();
            this.restoreStart();
            this.releaseReservation();
        }
        this.menuItem?.destroy();
        this.settingsItem?.destroy();
    }
}

class FloatingPanelExtension {
    constructor() {
        this.controls = new Map();
        this.idle = 0;
        this.signals = new SignalManager(null);
    }

    start(uuid) {
        this.settings = new ExtensionSettings(this, uuid);
        if (!this.settings.isReady)
            throw new Error(`${uuid}: Cinnamon could not initialise extension settings`);

        for (const [key, property] of Object.entries({
            [FLOATING_PANELS]: 'savedPanels',
            'equal-padding': 'equalPadding',
            padding: 'padding',
            'padding-top': 'paddingTop',
            'padding-bottom': 'paddingBottom',
            'padding-left': 'paddingLeft',
            'padding-right': 'paddingRight',
            'radius-left': 'radiusLeft',
            'radius-right': 'radiusRight',
            'use-theme-transparency': 'useThemeTransparency',
            transparency: 'transparency',
        })) {
            if (!this.settings.bind(key, property, () => this.queueRefresh()))
                throw new Error(`${uuid}: could not bind setting "${key}"`);
        }

        for (const key of ['panels-enabled', 'panels-autohide', 'panels-height'])
            this.signals.connect(global.settings, `changed::${key}`, () => this.queueRefresh());
        this.signals.connect(Main.layoutManager, 'monitors-changed', () => this.queueRefresh());
        this.signals.connect(Main.themeManager, 'theme-set', () => {
            for (const control of this.controls.values())
                control.themeBackground = null;
            this.queueRefresh();
        });
        this.refresh();
    }

    get floatingPanels() {
        // Generic settings have no schema-level type check. Only save a
        // replacement for malformed data when the user makes a new choice.
        return Array.isArray(this.savedPanels) ? this.savedPanels : [];
    }

    edgePadding(side) {
        if (this.equalPadding)
            return this.padding;
        switch (side) {
            case PanelLoc.top: return this.paddingTop;
            case PanelLoc.bottom: return this.paddingBottom;
            case PanelLoc.left: return this.paddingLeft;
            case PanelLoc.right: return this.paddingRight;
        }
    }

    queueRefresh() {
        if (!this.idle) {
            this.idle = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this.idle = 0;
                this.refresh();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    refresh() {
        const panels = new Set(Main.panelManager.getPanels().filter(panel => panel && !panel._destroyed));
        for (const [panel, control] of this.controls) {
            if (!panels.has(panel)) {
                control.destroy();
                this.controls.delete(panel);
            }
        }

        for (const panel of panels) {
            if (!this.controls.has(panel)) {
                const control = new PanelControl(panel, this);
                this.controls.set(panel, control);
                control.connect();
            }
            this.controls.get(panel).refresh(this.floatingPanels.includes(panel.panelId));
        }
    }

    toggle(id, floating) {
        const selected = new Set(this.floatingPanels);
        if (floating)
            selected.add(id);
        else
            selected.delete(id);
        this.savedPanels = [...selected];
        this.queueRefresh();
    }

    destroy() {
        if (this.idle) {
            GLib.source_remove(this.idle);
            this.idle = 0;
        }
        this.signals.disconnectAllSignals();
        for (const control of this.controls.values())
            control.destroy();
        this.controls.clear();
        if (this.settings?.isReady)
            this.settings.finalize();
    }
}

function init(meta) {
    metadata = meta;
    Gettext.bindtextdomain(meta.uuid, GLib.get_home_dir() + '/.local/share/locale');
}

function enable() {
    const instance = new FloatingPanelExtension();
    try {
        instance.start(metadata.uuid);
        controller = instance;
    } catch (error) {
        // Cinnamon does not call disable() after an unsuccessful enable().
        instance.destroy();
        throw error;
    }
}

function disable() {
    controller?.destroy();
    controller = null;
}
