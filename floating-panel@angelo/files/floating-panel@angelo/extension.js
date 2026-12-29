const St = imports.gi.St;
const GLib = imports.gi.GLib;
const Gio = imports.gi.Gio;
const Meta = imports.gi.Meta;
const Mainloop = imports.mainloop;
const Main = imports.ui.main;
const PopupMenu = imports.ui.popupMenu;
const Settings = imports.ui.settings;

const LOC = { top: 0, bottom: 1, left: 2, right: 3 };
const PATCHED = ["_moveResizePanel", "_hidePanel", "_showPanel", "_mouseOnPanel", "_getScaledPanelHeight", "_getProperty"];
const POLL_MS = 200;

let ext = null;
let uuid = null;

function isVertical(panel) {
    return panel.panelPosition == LOC.left || panel.panelPosition == LOC.right;
}

function realMonitor(panel) {
    return global.display.get_monitor_geometry(panel.monitorIndex);
}

function livePanels() {
    return Main.panelManager.panels.filter(p => p);
}

class FloatingPanel {
    constructor(uuid) {
        this.uuid = uuid;
        this.settings = new Settings.ExtensionSettings(this, uuid);
        for (let key of ["mode", "gap-edge", "gap-sides", "radius", "padding", "color-source", "shadow", "border", "transparency", "width", "thickness-offset", "autohide"])
            this.settings.bind(key, key.replace(/-/g, "_"), () => this.queueRefresh(true));
        this.patched = new Map();   // panel -> { style, spacer, pollId, relayoutId }
        this.signals = [];
        this.refreshId = 0;
        this.restyle = false;
        this.styleRequest = 0;
    }

    enable() {
        const watch = (obj, name, restyle) =>
            this.signals.push([obj, obj.connect(name, () => this.queueRefresh(restyle))]);
        for (let key of ["panels-enabled", "panels-height", "panels-autohide", "panel-edit-mode"])
            watch(global.settings, "changed::" + key, false);
        watch(Main.layoutManager, "monitors-changed", false);
        watch(Main.themeManager, "theme-set", true);
        this.patchMenus();
        this.queueRefresh(true);
    }

    disable() {
        if (this.refreshId) Mainloop.source_remove(this.refreshId);
        this.refreshId = 0;
        for (let [obj, id] of this.signals) obj.disconnect(id);
        this.signals = [];
        this.unloadHighlightStyle();
        if (this.originalCalculate && PopupMenu.PopupMenu.prototype._calculatePosition === this.patchedCalculate)
            PopupMenu.PopupMenu.prototype._calculatePosition = this.originalCalculate;
        for (let panel of Array.from(this.patched.keys()))
            this.unpatch(panel, !panel._destroyed);
        this.settings.finalize();
    }

    // Runs after Cinnamon's own handlers for the same change.
    queueRefresh(restyle) {
        this.restyle = this.restyle || restyle;
        if (this.refreshId) return;
        this.refreshId = Mainloop.idle_add(() => {
            this.refreshId = 0;
            this.refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    refresh() {
        const restyle = this.restyle;
        this.restyle = false;
        const panels = livePanels();
        for (let panel of Array.from(this.patched.keys()))
            if (!panels.includes(panel)) this.unpatch(panel, false);
        for (let panel of panels) {
            const isNew = !this.patched.has(panel);
            if (isNew) this.patch(panel);
            if (isNew || restyle) this.applyStyle(panel);
            this.applyAutohide(panel);
        }
        if (restyle) this.loadHighlightStyle();
        // Through Cinnamon, so that icons are resized when the thickness changes.
        if (restyle) for (let panel of panels) panel._moveResizePanel();
        for (let panel of panels) this.place(panel);
    }

    // Lets Cinnamon redo its auto-hide setup, only when the mode really changes.
    applyAutohide(panel) {
        if (panel._getProperty("panels-autohide", "s") != panel._autohideSettings)
            panel._processPanelAutoHide();
    }

    patch(panel) {
        const self = this;
        const data = { style: panel.actor.get_style(), spacer: null, pollId: 0, actorSignals: [] };
        this.patched.set(panel, data);
        const proto = Object.getPrototypeOf(panel);

        // The auto-hide choice of this extension wins over Cinnamon's panel setting,
        // without writing to it: disabling the extension brings the old one back.
        panel._getProperty = function (key, type) {
            if (key == "panels-autohide" && self.autohide != "system")
                return self.autohide;
            return proto._getProperty.call(this, key, type);
        };
        // Offset from the height chosen in Cinnamon's panel settings.
        panel._getScaledPanelHeight = function () {
            const height = proto._getScaledPanelHeight.call(this);
            return self.thickness_offset
                ? Math.max(20 * global.ui_scale, height + self.thickness_offset * global.ui_scale)
                : height;
        };
        panel._moveResizePanel = function () {
            const result = proto._moveResizePanel.call(this);
            self.place(this);
            return result;
        };
        // When hidden, the panel must reach the real screen edge, not the floating one.
        panel._hidePanel = function () {
            const inset = this.monitor;
            this.monitor = realMonitor(this);
            const result = proto._hidePanel.call(this);
            this.monitor = inset;
            return result;
        };
        panel._showPanel = function () {
            const result = proto._showPanel.call(this);
            self.startPoll(this);
            return result;
        };
        // The gap between panel and screen edge counts as "on the panel",
        // otherwise auto-hide would flicker.
        panel._mouseOnPanel = function () {
            this.actor.sync_hover();
            const [px, py] = global.get_pointer();
            const mon = realMonitor(this);
            let x1 = this.actor.x, y1 = this.actor.y;
            let x2 = x1 + this.actor.get_width(), y2 = y1 + this.actor.get_height();
            if (this.panelPosition == LOC.top) y1 = Math.min(y1, mon.y);
            if (this.panelPosition == LOC.bottom) y2 = Math.max(y2, mon.y + mon.height);
            if (this.panelPosition == LOC.left) x1 = Math.min(x1, mon.x);
            if (this.panelPosition == LOC.right) x2 = Math.max(x2, mon.x + mon.width);
            return x1 <= px && px <= x2 && y1 <= py && py <= y2;
        };

        // In dock mode the size follows the content.
        data.actorSignals.push(panel.actor.connect("queue-relayout", () => {
            if (this.mode == "dock") this.queueRefresh(false);
        }));
        // A style change makes Cinnamon recompute the geometry.
        data.actorSignals.push(panel.actor.connect("style-changed", () => this.queueRefresh(false)));
    }

    unpatch(panel, restore) {
        const data = this.patched.get(panel);
        this.patched.delete(panel);
        if (data.pollId) Mainloop.source_remove(data.pollId);
        if (data.spacer) {
            Main.layoutManager.removeChrome(data.spacer);
            data.spacer.destroy();
        }
        if (!restore) return;
        for (let id of data.actorSignals) panel.actor.disconnect(id);
        for (let name of PATCHED) delete panel[name];
        panel.actor.set_style(data.style);
        this.applyAutohide(panel);
        panel._monitorsChanged = true;   // forces Cinnamon to recompute the geometry
        panel._moveResizePanel();
        Main.layoutManager._chrome.modifyActorParams(panel.actor,
            { affectsStruts: panel._autohideSettings == "false" });
    }

    // Once the pointer leaves the gap no event reaches the panel, so check for it.
    startPoll(panel) {
        const data = this.patched.get(panel);
        if (!data || data.pollId || !panel.isHideable()) return;
        data.pollId = Mainloop.timeout_add(POLL_MS, () => {
            if (panel._destroyed || panel._hidden || !panel.isHideable()) {
                data.pollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            if (panel._mouseOnPanel() != panel._mouseEntered)
                panel._updatePanelVisibility();
            return GLib.SOURCE_CONTINUE;
        });
    }

    menuColor() {
        const probe = new St.BoxLayout({ style_class: "menu", visible: false });
        Main.uiGroup.add_child(probe);
        const color = probe.get_theme_node().get_background_color();
        const result = color.alpha > 20 ? [color.red, color.green, color.blue, color.alpha] : null;
        probe.destroy();
        return result;
    }

    // The hover/open highlight of the applets must be rounded like the panel.
    loadHighlightStyle() {
        this.unloadHighlightStyle();
        const panel = this.patched.keys().next().value;
        if (this.radius <= 0 || !panel) return;
        const c = panel.actor.get_theme_node().get_foreground_color();
        const all = state => `#panel .applet-box${state}`;
        const active = [":hover", ":checked", ":highlight"].map(all).join(", ");
        const css =
            `${all("")}, ${active} { border-radius: ${this.radius}px; }\n` +
            `${active} { border-image: none; background-image: none; background-gradient-direction: none;` +
            ` background-color: rgba(${c.red},${c.green},${c.blue},0.15); }\n`;
        const path = GLib.build_filenamev([GLib.get_user_cache_dir(), this.uuid + ".css"]);
        const request = ++this.styleRequest;
        Gio.File.new_for_path(path).replace_contents_bytes_async(
            new GLib.Bytes(new TextEncoder().encode(css)), null, false,
            Gio.FileCreateFlags.REPLACE_DESTINATION, null, (file, result) => {
                try {
                    file.replace_contents_finish(result);
                    if (request != this.styleRequest) return;   // outdated or disabled
                    this.theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
                    this.theme.load_stylesheet(path);
                    this.stylesheet = path;
                } catch (e) {
                    global.logError(e);
                }
            });
    }

    unloadHighlightStyle() {
        this.styleRequest++;
        if (this.theme && this.stylesheet) this.theme.unload_stylesheet(this.stylesheet);
        this.theme = this.stylesheet = null;
    }

    // Keeps the theme's look and only overrides what floating requires.
    applyStyle(panel) {
        const data = this.patched.get(panel);
        panel.actor.set_style(data.style);     // read the untouched theme first
        const node = panel.actor.get_theme_node();
        const background = node.get_background_color();
        const foreground = node.get_foreground_color();
        let css = (data.style ? data.style + ";" : "") + `border-radius: ${this.radius}px;`;
        // With rounded corners we paint the background ourselves: theme pictures
        // and border-images (on the panel or on its three zones) stay square.
        const flat = "border-image: none; background-image: none; background-gradient-direction: none;";
        // The background is always painted here, so the transparency applies to any theme.
        const opacity = 1 - this.transparency / 100;
        {
            let rgba = null;
            if (this.color_source != "menu" && background.alpha > 20)
                rgba = [background.red, background.green, background.blue, background.alpha];
            if (!rgba) rgba = this.menuColor();
            if (!rgba) {
                const lightText = (foreground.red + foreground.green + foreground.blue) / 3 > 128;
                rgba = lightText ? [40, 40, 40, 242] : [236, 236, 236, 242];
            }
            css += flat + `background-color: rgba(${rgba[0]},${rgba[1]},${rgba[2]},${opacity.toFixed(2)});`;
        }

        if (this.padding > 0 || this.radius > 0) {
            const sides = isVertical(panel) ? ["top", "bottom"] : ["left", "right"];
            // Extra room so the end icons stay inside the curve.
            const end = this.padding + Math.round(this.radius / 3);
            for (let side of sides) css += `padding-${side}: ${end}px;`;
        }
        if (this.shadow && opacity > 0) css += "box-shadow: 0px 2px 8px 0px rgba(0,0,0,0.35);";
        if (this.border && opacity > 0)
            css += `border: 1px solid rgba(${foreground.red},${foreground.green},${foreground.blue},0.25);`;
        panel.actor.set_style(css);
    }

    // Length the panel needs to hold its applets (dock mode).
    contentLength(panel) {
        const boxes = [panel._leftBox, panel._centerBox, panel._rightBox];
        const vertical = isVertical(panel);
        const [left, center, right] = boxes.map(box =>
            vertical ? box.get_preferred_height(-1)[1] : box.get_preferred_width(-1)[1]);
        const content = panel._centerBox.get_n_children() > 0
            ? center + 2 * Math.max(left, right)
            : left + right;
        const node = panel.actor.get_theme_node();
        const sides = vertical ? [St.Side.TOP, St.Side.BOTTOM] : [St.Side.LEFT, St.Side.RIGHT];
        let extra = 0;
        for (let side of sides) extra += node.get_padding(side) + node.get_border_width(side);
        return Math.ceil(content + extra);
    }

    // Space taken at top and bottom by horizontal panels, for the vertical ones.
    horizontalSpace(monitorIndex, position) {
        const gap = this.gap_edge * global.ui_scale;
        let space = 0;
        for (let p of this.patched.keys())
            if (p.monitorIndex == monitorIndex && p.panelPosition == position)
                space = Math.max(space, p.actor.get_height() + 2 * gap);
        return space;
    }

    place(panel) {
        if (panel._destroyed || !this.patched.has(panel) || !panel.actor) return;
        const scale = global.ui_scale;
        const gap = Math.round(this.gap_edge * scale);
        const side = Math.round(this.gap_sides * scale);
        const mon = realMonitor(panel);
        const vertical = isVertical(panel);
        const thickness = panel._getScaledPanelHeight();

        let top = mon.y, available;
        if (vertical) {
            const above = this.horizontalSpace(panel.monitorIndex, LOC.top);
            const below = this.horizontalSpace(panel.monitorIndex, LOC.bottom);
            top += above;
            available = mon.height - above - below - 2 * side;
        } else {
            available = mon.width - 2 * side;
        }

        // Never narrower than the applets need, or the icons would overlap.
        let length = available;
        if (this.mode == "full" && !panel._panelEditMode)
            length = Math.min(available,
                Math.max(this.contentLength(panel), Math.round(available * this.width / 100)));
        if (this.mode == "dock" && !panel._panelEditMode)
            length = Math.min(available, Math.max(this.contentLength(panel), 4 * thickness));
        const start = side + Math.floor((available - length) / 2);

        let x, y;
        const hidden = panel._hidden;
        if (vertical) {
            y = top + start;
            if (panel.panelPosition == LOC.left)
                x = hidden ? mon.x - thickness + 1 : mon.x + gap;
            else
                x = hidden ? mon.x + mon.width - 1 : mon.x + mon.width - thickness - gap;
        } else {
            x = mon.x + start;
            if (panel.panelPosition == LOC.top)
                y = hidden ? mon.y - thickness + 1 : mon.y + gap;
            else
                y = hidden ? mon.y + mon.height - 1 : mon.y + mon.height - thickness - gap;
        }
        const width = vertical ? thickness : length;
        const height = vertical ? length : thickness;

        const actor = panel.actor;
        actor.margin_top = actor.margin_bottom = actor.margin_left = actor.margin_right = 0;
        // Only touch the actor when something differs, and never cut a running
        // auto-hide animation just because an applet asked for a relayout.
        const resize = actor.get_width() != width || actor.get_height() != height;
        const sliding = actor.get_transition("x") || actor.get_transition("y");
        const changed = resize || (!sliding && (actor.x != x || actor.y != y));
        if (changed) {
            actor.remove_all_transitions();
            actor.set_size(width, height);
            actor.set_position(x, y);
            panel._setClipRegion(hidden);
        }

        // Cinnamon computes show positions and window overlap from panel.monitor.
        panel.monitor = new Meta.Rectangle({
            x: mon.x + (panel.panelPosition == LOC.left ? gap : 0),
            y: mon.y + (panel.panelPosition == LOC.top ? gap : 0),
            width: mon.width - (vertical ? gap : 0),
            height: mon.height - (vertical ? 0 : gap)
        });

        this.updateSpacer(panel, mon, thickness, gap);
        if (changed) panel._updatePanelVisibility();
    }

    // A floating panel does not touch the edge, so it cannot reserve space itself:
    // an invisible actor does it, so maximised windows stop above the panel.
    updateSpacer(panel, mon, thickness, gap) {
        const data = this.patched.get(panel);
        Main.layoutManager._chrome.modifyActorParams(panel.actor, { affectsStruts: false });
        if (panel._autohideSettings != "false") {
            if (data.spacer) {
                Main.layoutManager.removeChrome(data.spacer);
                data.spacer.destroy();
                data.spacer = null;
            }
            return;
        }
        if (!data.spacer) {
            data.spacer = new St.Widget({ reactive: false, opacity: 0 });
            Main.layoutManager.addChrome(data.spacer, { affectsStruts: true, affectsInputRegion: false });
        }
        const size = thickness + gap;   // maximised windows touch the panel
        const spacer = data.spacer;
        if (isVertical(panel)) {
            spacer.set_size(size, mon.height);
            spacer.set_position(panel.panelPosition == LOC.left ? mon.x : mon.x + mon.width - size, mon.y);
        } else {
            spacer.set_size(mon.width, size);
            spacer.set_position(mon.x, panel.panelPosition == LOC.top ? mon.y : mon.y + mon.height - size);
        }
    }

    // Menus must open above the floating panel, not over it.
    patchMenus() {
        const self = this;
        const original = PopupMenu.PopupMenu.prototype._calculatePosition;
        this.originalCalculate = original;
        const patchedCalculate = function () {
            let [x, y] = original.call(this);
            const monitor = Main.layoutManager.findMonitorForActor(this.sourceActor);
            const [, , width, height] = this.actor.get_preferred_size();
            for (let panel of self.patched.keys()) {
                if (panel.monitorIndex != monitor.index || !panel.getIsVisible()) continue;
                const mon = realMonitor(panel);
                const used = panel._getScaledPanelHeight() + Math.round(self.gap_edge * global.ui_scale);
                if (panel.panelPosition == LOC.bottom) y = Math.min(y, mon.y + mon.height - used - height);
                if (panel.panelPosition == LOC.top) y = Math.max(y, mon.y + used);
                if (panel.panelPosition == LOC.left) x = Math.max(x, mon.x + used);
                if (panel.panelPosition == LOC.right) x = Math.min(x, mon.x + mon.width - used - width);
            }
            return [x, y];
        };
        this.patchedCalculate = patchedCalculate;
        PopupMenu.PopupMenu.prototype._calculatePosition = patchedCalculate;
    }
}

function init(metadata) {
    uuid = metadata.uuid;
}

function enable() {
    try {
        ext = new FloatingPanel(uuid);
        ext.enable();
    } catch (e) {
        global.logError(e);
        disable();
        throw e;
    }
}

function disable() {
    if (ext) ext.disable();
    ext = null;
}
