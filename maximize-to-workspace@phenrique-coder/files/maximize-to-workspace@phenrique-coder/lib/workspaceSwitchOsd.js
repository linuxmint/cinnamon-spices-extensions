const Clutter = imports.gi.Clutter;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const St = imports.gi.St;
const Main = imports.ui.main;

const OSD_FADE_IN_MS = 110;
const OSD_FADE_OUT_MS = 180;
const OSD_DISPLAY_DURATION_MS = 950;

function _colorToRgba(color, alphaOverride) {
    if (!color) {
        return null;
    }
    const alpha = (alphaOverride !== undefined && alphaOverride !== null)
        ? alphaOverride
        : (color.alpha / 255);
    return `rgba(${color.red}, ${color.green}, ${color.blue}, ${alpha.toFixed(3)})`;
}

function _isColorDark(color) {
    if (!color) {
        return true;
    }
    const luminance = (0.299 * color.red + 0.587 * color.green + 0.114 * color.blue) / 255;
    return luminance < 0.5;
}

function _safeGetGSettings(schemaId) {
    try {
        const schemaSource = Gio.SettingsSchemaSource.get_default();
        if (!schemaSource) {
            return null;
        }
        const schema = schemaSource.lookup(schemaId, true);
        if (!schema) {
            return null;
        }
        return new Gio.Settings({ schema_id: schemaId });
    } catch (e) {
        return null;
    }
}

var WorkspaceSwitchOsd = class WorkspaceSwitchOsd {
    constructor(uuid, settingsManager, translateFn) {
        this._uuid = uuid;
        this._settingsManager = settingsManager;
        this._ = translateFn || ((s) => s);

        this._container = null;
        this._titleLabel = null;
        this._counterLabel = null;
        this._dotsBox = null;
        this._bgProbe = null;
        this._menuProbe = null;
        this._accentProbe = null;
        this._portalSettings = _safeGetGSettings('org.x.apps.portal');
        this._interfaceSettings = _safeGetGSettings('org.cinnamon.desktop.interface');
        this._cinnamonThemeSettings = _safeGetGSettings('org.cinnamon.theme');
        this._hideTimerId = null;
    }

    _getWorkspaceName(index) {
        let name = '';
        try {
            name = Main.getWorkspaceName(index);
        } catch (e) {
            name = '';
        }

        if (!name || !name.trim()) {
            return `${this._('Workspace')} ${index + 1}`;
        }

        return name.trim();
    }

    _getActiveMonitor() {
        if (!Main.layoutManager) {
            return null;
        }

        return Main.layoutManager.currentMonitor || Main.layoutManager.primaryMonitor || null;
    }

    _ensureProbes() {
        if (!Main.uiGroup) {
            return;
        }

        if (!this._bgProbe) {
            this._bgProbe = new St.Widget({
                style_class: 'osd-window info-osd workspace-switch-osd',
                reactive: false,
                visible: false
            });
            Main.uiGroup.add_child(this._bgProbe);
        }

        if (!this._menuProbe) {
            this._menuProbe = new St.Widget({
                style_class: 'menu',
                reactive: false,
                visible: false
            });
            Main.uiGroup.add_child(this._menuProbe);
        }

        if (!this._accentProbe) {
            this._accentProbe = new St.Widget({
                style_class: 'workspace-switch-osd-indicator',
                reactive: false,
                visible: false
            });
            this._accentProbe.add_style_pseudo_class('active');
            Main.uiGroup.add_child(this._accentProbe);
        }
    }

    _isLightTheme() {
        try {
            if (this._portalSettings) {
                const scheme = String(this._portalSettings.get_string('color-scheme') || '').toLowerCase();
                if (scheme === 'prefer-light') {
                    return true;
                }
                if (scheme === 'prefer-dark') {
                    return false;
                }
            }
        } catch (e) {}

        try {
            if (this._interfaceSettings) {
                const gtkTheme = String(this._interfaceSettings.get_string('gtk-theme') || '').toLowerCase();
                if (gtkTheme.includes('dark')) {
                    return false;
                }
                if (gtkTheme.includes('light')) {
                    return true;
                }
            }
        } catch (e) {}

        try {
            if (this._cinnamonThemeSettings) {
                const shellTheme = String(this._cinnamonThemeSettings.get_string('name') || '').toLowerCase();
                if (shellTheme.includes('dark')) {
                    return false;
                }
                if (shellTheme.includes('light')) {
                    return true;
                }
            }
        } catch (e) {}

        try {
            if (this._menuProbe) {
                this._menuProbe.ensure_style();
                const node = this._menuProbe.get_theme_node();
                const fg = node ? node.get_foreground_color() : null;
                if (fg && fg.alpha > 0) {
                    return _isColorDark(fg);
                }
            }
        } catch (e) {}

        return false;
    }

    _resolveThemeColors() {
        this._ensureProbes();

        const isLight = this._isLightTheme();
        const palette = isLight
            ? {
                bg: 'rgba(250, 250, 252, 0.94)',
                fg: '#1e1e24',
                border: 'rgba(0, 0, 0, 0.12)',
                shadow: '0 8px 28px rgba(0, 0, 0, 0.18)',
                badgeBg: 'rgba(0, 0, 0, 0.08)',
                badgeFg: 'rgba(30, 30, 36, 0.78)',
                dotInactive: 'rgba(0, 0, 0, 0.22)',
                dotActive: '#3584e4'
            }
            : {
                bg: 'rgba(24, 26, 32, 0.92)',
                fg: '#ffffff',
                border: 'rgba(255, 255, 255, 0.16)',
                shadow: '0 8px 28px rgba(0, 0, 0, 0.45)',
                badgeBg: 'rgba(255, 255, 255, 0.12)',
                badgeFg: 'rgba(255, 255, 255, 0.78)',
                dotInactive: 'rgba(255, 255, 255, 0.32)',
                dotActive: '#4a90e2'
            };

        try {
            if (this._bgProbe) {
                this._bgProbe.ensure_style();
                const node = this._bgProbe.get_theme_node();
                if (node) {
                    const bgColor = node.get_background_color();
                    const bgMatchesMode = bgColor && bgColor.alpha > 0 && (_isColorDark(bgColor) !== isLight);
                    if (bgMatchesMode) {
                        const effectiveAlpha = Math.max(0.90, bgColor.alpha / 255);
                        palette.bg = _colorToRgba(bgColor, effectiveAlpha);

                        const fgColor = node.get_foreground_color();
                        if (fgColor && fgColor.alpha > 0 && (_isColorDark(fgColor) === isLight)) {
                            palette.fg = _colorToRgba(fgColor, 1.0);
                            palette.badgeBg = _colorToRgba(fgColor, isLight ? 0.08 : 0.12);
                            palette.badgeFg = _colorToRgba(fgColor, 0.78);
                            palette.dotInactive = _colorToRgba(fgColor, isLight ? 0.24 : 0.32);
                        }

                        const borderColor = node.get_border_color(St.Side.TOP);
                        if (borderColor && borderColor.alpha > 0) {
                            palette.border = _colorToRgba(borderColor, null);
                        }
                    }
                }
            }
        } catch (e) {}

        try {
            if (this._accentProbe) {
                this._accentProbe.ensure_style();
                const accentNode = this._accentProbe.get_theme_node();
                if (accentNode) {
                    const accentColor = accentNode.get_background_color();
                    if (accentColor && accentColor.alpha > 0) {
                        palette.dotActive = _colorToRgba(accentColor, 1.0);
                    }
                }
            }
        } catch (e) {}

        return palette;
    }

    _ensureActor() {
        if (this._container || !Main.uiGroup) {
            return;
        }

        const container = new St.BoxLayout({
            name: 'mtw-workspace-switch-osd',
            vertical: true,
            reactive: false,
            visible: false
        });

        const headerRow = new St.BoxLayout({
            vertical: false,
            reactive: false,
            x_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 10px;'
        });

        this._titleLabel = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER
        });

        this._counterLabel = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER
        });

        headerRow.add_child(this._titleLabel);
        headerRow.add_child(this._counterLabel);
        container.add_child(headerRow);

        this._dotsBox = new St.BoxLayout({
            vertical: false,
            reactive: false,
            x_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 6px; padding-top: 2px;'
        });
        container.add_child(this._dotsBox);

        Main.uiGroup.add_child(container);
        this._container = container;
    }

    _updateContent(workspaceIndex, totalWorkspaces) {
        if (!this._container || !this._titleLabel || !this._counterLabel || !this._dotsBox) {
            return;
        }

        const colors = this._resolveThemeColors();
        const safeTotal = Math.max(1, Number(totalWorkspaces) || 1);
        const safeIndex = Math.max(0, Math.min(safeTotal - 1, Number(workspaceIndex) || 0));

        this._container.set_style([
            `background-color: ${colors.bg};`,
            `border: 1px solid ${colors.border};`,
            'border-radius: 14px;',
            'padding: 14px 24px;',
            `box-shadow: ${colors.shadow};`,
            'spacing: 8px;'
        ].join(' '));

        this._titleLabel.set_style(`color: ${colors.fg}; font-size: 14pt; font-weight: bold;`);
        this._titleLabel.set_text(this._getWorkspaceName(safeIndex));

        this._counterLabel.set_style([
            `color: ${colors.badgeFg};`,
            'font-size: 10pt;',
            'font-weight: bold;',
            `background-color: ${colors.badgeBg};`,
            'border-radius: 999px;',
            'padding: 2px 9px;'
        ].join(' '));
        this._counterLabel.set_text(`${safeIndex + 1} / ${safeTotal}`);

        this._dotsBox.destroy_all_children();
        for (let i = 0; i < safeTotal; i++) {
            const isActive = (i === safeIndex);
            const dot = new St.Widget({
                reactive: false,
                style: isActive
                    ? `width: 22px; height: 6px; border-radius: 3px; background-color: ${colors.dotActive};`
                    : `width: 6px; height: 6px; border-radius: 3px; background-color: ${colors.dotInactive};`
            });
            this._dotsBox.add_child(dot);
        }
    }

    _positionActor() {
        if (!this._container) {
            return;
        }

        const monitor = this._getActiveMonitor();
        if (!monitor) {
            return;
        }

        const [, natWidth] = this._container.get_preferred_width(-1);
        const [, natHeight] = this._container.get_preferred_height(natWidth);

        const width = Math.max(1, Math.round(natWidth));
        const height = Math.max(1, Math.round(natHeight));

        const x = monitor.x + Math.round((monitor.width - width) / 2);
        const y = monitor.y + Math.round((monitor.height - height) / 2);

        this._container.set_position(x, y);
    }

    _clearHideTimer() {
        if (this._hideTimerId) {
            GLib.source_remove(this._hideTimerId);
            this._hideTimerId = null;
        }
    }

    show(workspaceIndex, totalWorkspaces) {
        if (!this._settingsManager || !this._settingsManager.showWorkspaceSwitchOsd) {
            return;
        }

        this._ensureActor();
        if (!this._container) {
            return;
        }

        this._clearHideTimer();
        this._updateContent(workspaceIndex, totalWorkspaces);

        try {
            if (typeof this._container.remove_all_transitions === 'function') {
                this._container.remove_all_transitions();
            }
        } catch (e) {}

        try {
            if (Main.uiGroup) {
                Main.uiGroup.set_child_above_sibling(this._container, null);
            }
        } catch (e) {}

        const wasVisible = this._container.visible && this._container.opacity > 0;
        this._container.show();
        this._positionActor();

        if (!wasVisible) {
            this._container.opacity = 0;
            this._container.ease({
                opacity: 255,
                duration: OSD_FADE_IN_MS,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD
            });
        } else {
            this._container.opacity = 255;
        }

        this._hideTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, OSD_DISPLAY_DURATION_MS, () => {
            this._hideTimerId = null;
            this._fadeOut();
            return GLib.SOURCE_REMOVE;
        });
    }

    _fadeOut() {
        if (!this._container) {
            return;
        }

        const actor = this._container;
        actor.ease({
            opacity: 0,
            duration: OSD_FADE_OUT_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (this._container === actor) {
                    try {
                        actor.hide();
                    } catch (e) {}
                }
            }
        });
    }

    hideImmediate() {
        this._clearHideTimer();
        if (this._container) {
            try {
                if (typeof this._container.remove_all_transitions === 'function') {
                    this._container.remove_all_transitions();
                }
                this._container.opacity = 0;
                this._container.hide();
            } catch (e) {}
        }
    }

    _destroyActor(actor) {
        if (!actor) {
            return;
        }

        try {
            if (typeof actor.remove_all_transitions === 'function') {
                actor.remove_all_transitions();
            }
        } catch (e) {}

        try {
            const parent = actor.get_parent();
            if (parent) {
                parent.remove_child(actor);
            }
        } catch (e) {}

        try {
            actor.destroy();
        } catch (e) {}
    }

    destroy() {
        this._clearHideTimer();

        this._destroyActor(this._container);
        this._container = null;

        this._destroyActor(this._bgProbe);
        this._bgProbe = null;

        this._destroyActor(this._menuProbe);
        this._menuProbe = null;

        this._destroyActor(this._accentProbe);
        this._accentProbe = null;

        this._portalSettings = null;
        this._interfaceSettings = null;
        this._cinnamonThemeSettings = null;
        this._titleLabel = null;
        this._counterLabel = null;
        this._dotsBox = null;
        this._settingsManager = null;
        this._ = null;
    }
};
