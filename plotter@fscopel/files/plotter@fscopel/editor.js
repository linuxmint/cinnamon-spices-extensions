// Plotter layout editor: a full-screen overlay on one monitor where zones
// are split, resized, merged and deleted with the mouse.
//
//   Click                 split the zone side by side (vertical line)
//   Shift + click         split the zone top / bottom (horizontal line)
//   Drag a line           move a divider (resizes the zones on both sides)
//   Ctrl + click          select / deselect zones
//   M                     merge the selected zones (must form a rectangle)
//   Delete                remove the selected zones
//   Ctrl + Z              undo
//   H                     hide / show the toolbar
//   Esc                   clear selection, or close without saving
//
// Zones are kept as fractions (0..1) of the monitor's work area, the same
// format as the layout files.

const { Clutter, GLib, St } = imports.gi;
const Main = imports.ui.main;

// Translations: Cinnamon Spices compiles po/*.po into this domain.
const Gettext = imports.gettext;
const UUID = 'plotter@fscopel';
Gettext.bindtextdomain(UUID, GLib.build_filenamev([GLib.get_user_data_dir(), 'locale']));

function _(str) {
    return Gettext.dgettext(UUID, str);
}

const MIN_SIZE = 0.03;     // smallest zone side, as a fraction of the screen
const SNAP_STEP = 0.005;   // split and divider positions snap to 0.5% steps...
const EDGE_SNAP = 0.01;    // ...or to an existing edge within 1%
const DIVIDER_HIT_PX = 8;  // how close the pointer must be to grab a line
const CLICK_SLOP_PX = 4;   // movement allowed for a press to count as a click
const ZONE_INSET_PX = 3;   // visual spacing between zone boxes
const UNDO_LIMIT = 50;
const EPS = 1e-4;

const HELP_TEXT = [
    _('Click: split side by side'),
    _('Shift+click: split top/bottom'),
    _('Drag a line: resize'),
    _('Ctrl+click: select'),
    _('M: merge'),
    _('Del: delete'),
    _('Ctrl+Z: undo'),
    _('H: hide toolbar'),
    _('Esc: close'),
].join('  \u00b7  ');

function cloneZones(zones) {
    return zones.map(z => ({ x: z.x, y: z.y, w: z.w, h: z.h }));
}

function near(a, b) {
    return Math.abs(a - b) < EPS;
}

// Axis helpers so vertical and horizontal dividers share one code path.
// 'v' = vertical line (moves along x), 'h' = horizontal line (moves along y).
const AXES = {
    v: { pos: 'x', size: 'w', crossPos: 'y', crossSize: 'h' },
    h: { pos: 'y', size: 'h', crossPos: 'x', crossSize: 'w' },
};

var LayoutEditor = class LayoutEditor {
    // layout:  { id, name, zones } to start from (zones are copied)
    // saveModes: which save buttons to show, e.g. [{ label, asNew }]
    // onSave({ name, zones }, asNew) -> error message or null; closes on null
    // onClose() is called once when the editor goes away
    constructor({ monitorIndex, layout, saveModes, onSave, onClose }) {
        this._onSave = onSave;
        this._onClose = onClose;
        this._zones = cloneZones(layout.zones);
        this._initialZones = cloneZones(layout.zones);
        this._initialName = layout.name;
        this._selected = new Set();
        this._undo = [];
        this._press = null;        // { x, y, divider, before, moved }
        this._lastPointer = null;
        this._zoneActors = [];
        this._closed = false;

        const ws = global.workspace_manager.get_active_workspace();
        this._area = ws.get_work_area_for_monitor(monitorIndex);
        this._monitor = Main.layoutManager.monitors[monitorIndex];

        this._buildActors(saveModes);
        this._render();

        if (!Main.pushModal(this.actor)) {
            this.actor.destroy();
            this._closed = true;
            throw new Error(_('Could not grab the keyboard and mouse for the editor.'));
        }
        global.stage.set_key_focus(this.actor);
    }

    close() {
        if (this._closed)
            return;
        this._closed = true;
        try {
            Main.popModal(this.actor);
        } catch (e) {
            global.logError(`Plotter editor: popModal failed: ${e}`);
        }
        this.actor.destroy();
        this._onClose();
    }

    // ---- actors ----------------------------------------------------------

    _buildActors(saveModes) {
        const m = this._monitor;
        this.actor = new St.Widget({
            reactive: true,
            can_focus: true,
            x: 0,
            y: 0,
            width: global.stage.width,
            height: global.stage.height,
        });
        Main.uiGroup.add_child(this.actor);

        this.actor.add_child(new St.Widget({
            style_class: 'plotter-editor-backdrop',
            x: m.x,
            y: m.y,
            width: m.width,
            height: m.height,
        }));

        this._zoneLayer = new St.Widget();
        this.actor.add_child(this._zoneLayer);

        this._guide = new St.Widget({ style_class: 'plotter-editor-guide', visible: false });
        this.actor.add_child(this._guide);

        this._buildToolbar(saveModes);

        this.actor.connect('button-press-event', (a, e) => this._onButtonPress(e));
        this.actor.connect('button-release-event', (a, e) => this._onButtonRelease(e));
        this.actor.connect('motion-event', (a, e) => this._onMotion(e));
        this.actor.connect('key-press-event', (a, e) => this._onKeyPress(e));
        this.actor.connect('key-release-event', (a, e) => this._onKeyRelease(e));
    }

    _buildToolbar(saveModes) {
        this._toolbar = new St.BoxLayout({
            style_class: 'plotter-editor-toolbar',
            vertical: true,
            reactive: true,
        });

        const row = new St.BoxLayout({ style_class: 'plotter-editor-row' });
        row.add_child(new St.Label({
            style_class: 'plotter-editor-title',
            text: _('Layout name'),
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._entry = new St.Entry({
            style_class: 'plotter-editor-entry',
            text: this._initialName,
            can_focus: true,
        });
        row.add_child(this._entry);

        const button = (label, primary, callback) => {
            const b = new St.Button({
                label,
                style_class: primary
                    ? 'plotter-editor-button plotter-editor-button-primary'
                    : 'plotter-editor-button',
            });
            b.connect('clicked', callback);
            row.add_child(b);
        };
        saveModes.forEach((mode, i) =>
            button(mode.label, i === 0, () => this._save(mode.asNew)));
        button(_('Start over'), false, () => this._startOver());
        button(_('Revert'), false, () => this._revert());
        button(_('Cancel'), false, () => this.close());
        this._toolbar.add_child(row);

        this._toolbar.add_child(new St.Label({ style_class: 'plotter-editor-help', text: HELP_TEXT }));
        this._status = new St.Label({ style_class: 'plotter-editor-status', text: '', visible: false });
        this._toolbar.add_child(this._status);

        this.actor.add_child(this._toolbar);

        // Centre it at the top of the work area once it has a size.
        const [, natW] = this._toolbar.get_preferred_width(-1);
        const a = this._area;
        this._toolbar.set_position(Math.round(a.x + (a.width - natW) / 2), a.y + 16);
    }

    _setStatus(text) {
        this._status.text = text || '';
        this._status.visible = !!text;
    }

    // ---- coordinates -----------------------------------------------------

    _toFraction(x, y) {
        const a = this._area;
        return [(x - a.x) / a.width, (y - a.y) / a.height];
    }

    _toPixels(z) {
        const a = this._area;
        const x0 = Math.round(a.x + z.x * a.width);
        const y0 = Math.round(a.y + z.y * a.height);
        const x1 = Math.round(a.x + (z.x + z.w) * a.width);
        const y1 = Math.round(a.y + (z.y + z.h) * a.height);
        return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    }

    _zoneAt(fx, fy) {
        return this._zones.findIndex(z =>
            fx >= z.x && fx < z.x + z.w && fy >= z.y && fy < z.y + z.h);
    }

    // ---- rendering -------------------------------------------------------

    _render() {
        if (this._zoneActors.length !== this._zones.length) {
            this._zoneLayer.destroy_all_children();
            this._zoneActors = this._zones.map(() => {
                const actor = new St.Widget({ layout_manager: new Clutter.BinLayout() });
                const box = new St.BoxLayout({
                    vertical: true,
                    x_expand: true,
                    y_expand: true,
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                const number = new St.Label({ style_class: 'plotter-editor-number', x_align: Clutter.ActorAlign.CENTER });
                const size = new St.Label({ style_class: 'plotter-editor-size', x_align: Clutter.ActorAlign.CENTER });
                box.add_child(number);
                box.add_child(size);
                actor.add_child(box);
                this._zoneLayer.add_child(actor);
                return { actor, number, size };
            });
        }

        this._zones.forEach((z, i) => {
            const { actor, number, size } = this._zoneActors[i];
            const p = this._toPixels(z);
            actor.set_position(p.x + ZONE_INSET_PX, p.y + ZONE_INSET_PX);
            actor.set_size(Math.max(1, p.width - 2 * ZONE_INSET_PX),
                Math.max(1, p.height - 2 * ZONE_INSET_PX));
            actor.style_class = this._selected.has(i)
                ? 'plotter-editor-zone plotter-editor-zone-selected'
                : 'plotter-editor-zone';
            number.text = String(i + 1);
            size.text = `${Math.round(z.w * 100)}% × ${Math.round(z.h * 100)}%\n` +
                        `${p.width} × ${p.height} px`;
        });
        this._updateGuide();
    }

    // Shows either the divider under the pointer (or being dragged) or a
    // preview of where a click would split the zone.
    _updateGuide() {
        const g = this._guide;
        const ptr = this._lastPointer;
        if (!ptr || this._toolbar.visible && this._isOverToolbar(ptr.x, ptr.y)) {
            g.visible = false;
            return;
        }

        const divider = this._press && this._press.divider
            ? this._press.divider
            : this._dividerAt(ptr.x, ptr.y);
        if (divider) {
            const span = this._groupSpan(divider);
            const a = this._area;
            g.style_class = 'plotter-editor-guide plotter-editor-divider';
            if (divider.orient === 'v') {
                const x = Math.round(a.x + divider.coord * a.width);
                g.set_position(x - 2, Math.round(a.y + span[0] * a.height));
                g.set_size(4, Math.round((span[1] - span[0]) * a.height));
            } else {
                const y = Math.round(a.y + divider.coord * a.height);
                g.set_position(Math.round(a.x + span[0] * a.width), y - 2);
                g.set_size(Math.round((span[1] - span[0]) * a.width), 4);
            }
            g.visible = true;
            return;
        }

        const [fx, fy] = this._toFraction(ptr.x, ptr.y);
        const i = this._zoneAt(fx, fy);
        if (i < 0 || this._press || ptr.ctrl) {
            g.visible = false;
            return;
        }
        const z = this._zones[i];
        const p = this._toPixels(z);
        const a = this._area;
        g.style_class = 'plotter-editor-guide';
        if (ptr.shift) {
            const y = Math.round(a.y + this._snap(fy, 'h', null) * a.height);
            g.set_position(p.x, y - 1);
            g.set_size(p.width, 2);
        } else {
            const x = Math.round(a.x + this._snap(fx, 'v', null) * a.width);
            g.set_position(x - 1, p.y);
            g.set_size(2, p.height);
        }
        g.visible = true;
    }

    _isOverToolbar(x, y) {
        const [tx, ty] = this._toolbar.get_transformed_position();
        const [tw, th] = this._toolbar.get_transformed_size();
        return x >= tx && x < tx + tw && y >= ty && y < ty + th;
    }

    // ---- snapping --------------------------------------------------------

    // Snap a fraction to an existing edge on the same axis (within
    // EDGE_SNAP), otherwise to the SNAP_STEP grid. `ignore` is an edge
    // coordinate to skip (the divider being dragged).
    _snap(v, orient, ignore) {
        const ax = AXES[orient];
        let best = null, bestDist = EDGE_SNAP;
        for (const z of this._zones) {
            for (const e of [z[ax.pos], z[ax.pos] + z[ax.size]]) {
                if (ignore !== null && near(e, ignore))
                    continue;
                const d = Math.abs(e - v);
                if (d < bestDist && e > EPS && e < 1 - EPS) {
                    best = e;
                    bestDist = d;
                }
            }
        }
        if (best !== null)
            return best;
        return Math.round(v / SNAP_STEP) * SNAP_STEP;
    }

    // ---- dividers --------------------------------------------------------

    // The internal zone edge nearest the pointer, within DIVIDER_HIT_PX.
    _dividerAt(x, y) {
        const [fx, fy] = this._toFraction(x, y);
        const a = this._area;
        let best = null, bestDist = DIVIDER_HIT_PX;
        for (const z of this._zones) {
            for (const orient of ['v', 'h']) {
                const ax = AXES[orient];
                const along = orient === 'v' ? fy : fx;
                if (along < z[ax.crossPos] || along > z[ax.crossPos] + z[ax.crossSize])
                    continue;
                for (const e of [z[ax.pos], z[ax.pos] + z[ax.size]]) {
                    if (e < EPS || e > 1 - EPS)
                        continue;   // screen edge, not a divider
                    const distPx = orient === 'v'
                        ? Math.abs(x - (a.x + e * a.width))
                        : Math.abs(y - (a.y + e * a.height));
                    if (distPx < bestDist) {
                        best = { orient, coord: e, along };
                        bestDist = distPx;
                    }
                }
            }
        }
        return best;
    }

    // All zone edges that make up one continuous divider line: edges at the
    // same coordinate whose extents overlap, starting from the pointer.
    _group(divider) {
        const ax = AXES[divider.orient];
        const edges = [];
        this._zones.forEach((z, i) => {
            const start = z[ax.crossPos], end = z[ax.crossPos] + z[ax.crossSize];
            if (near(z[ax.pos] + z[ax.size], divider.coord))
                edges.push({ i, side: 'before', start, end });
            if (near(z[ax.pos], divider.coord))
                edges.push({ i, side: 'after', start, end });
        });

        const group = edges.filter(e => divider.along >= e.start - EPS && divider.along <= e.end + EPS);
        let grew = true;
        while (grew) {
            grew = false;
            for (const e of edges) {
                if (group.includes(e))
                    continue;
                if (group.some(g => e.start < g.end - EPS && g.start < e.end - EPS)) {
                    group.push(e);
                    grew = true;
                }
            }
        }
        return group;
    }

    _groupSpan(divider) {
        const group = this._group(divider);
        if (!group.length)
            return [0, 0];
        return [Math.min(...group.map(e => e.start)), Math.max(...group.map(e => e.end))];
    }

    _moveDivider(drag, fraction) {
        const ax = AXES[drag.orient];
        // Work from the zones as they were when the drag started.
        this._zones = cloneZones(drag.startZones);
        let lo = MIN_SIZE, hi = 1 - MIN_SIZE;
        for (const e of drag.group) {
            const z = this._zones[e.i];
            if (e.side === 'before')
                lo = Math.max(lo, z[ax.pos] + MIN_SIZE);
            else
                hi = Math.min(hi, z[ax.pos] + z[ax.size] - MIN_SIZE);
        }
        const c = Math.min(hi, Math.max(lo, this._snap(fraction, drag.orient, drag.coord)));
        for (const e of drag.group) {
            const z = this._zones[e.i];
            if (e.side === 'before') {
                z[ax.size] = c - z[ax.pos];
            } else {
                z[ax.size] = z[ax.pos] + z[ax.size] - c;
                z[ax.pos] = c;
            }
        }
        drag.divider.coord = c;
    }

    // ---- edits -----------------------------------------------------------

    _pushUndo(zones = this._zones) {
        this._undo.push(cloneZones(zones));
        if (this._undo.length > UNDO_LIMIT)
            this._undo.shift();
    }

    _split(i, fx, fy, horizontal) {
        const z = this._zones[i];
        let a, b;
        if (horizontal) {
            const c = this._snap(fy, 'h', null);
            if (c - z.y < MIN_SIZE || z.y + z.h - c < MIN_SIZE)
                return this._setStatus(_('Too close to the edge of the zone to split there.'));
            a = { x: z.x, y: z.y, w: z.w, h: c - z.y };
            b = { x: z.x, y: c, w: z.w, h: z.y + z.h - c };
        } else {
            const c = this._snap(fx, 'v', null);
            if (c - z.x < MIN_SIZE || z.x + z.w - c < MIN_SIZE)
                return this._setStatus(_('Too close to the edge of the zone to split there.'));
            a = { x: z.x, y: z.y, w: c - z.x, h: z.h };
            b = { x: c, y: z.y, w: z.x + z.w - c, h: z.h };
        }
        this._pushUndo();
        this._zones.splice(i, 1, a, b);
        this._selected.clear();
        this._setStatus(null);
        this._render();
    }

    _merge() {
        const sel = [...this._selected].sort((p, q) => p - q);
        if (sel.length < 2)
            return this._setStatus(_('Ctrl+click two or more zones, then press M to merge them.'));

        const zs = sel.map(i => this._zones[i]);
        const x0 = Math.min(...zs.map(z => z.x)), y0 = Math.min(...zs.map(z => z.y));
        const x1 = Math.max(...zs.map(z => z.x + z.w)), y1 = Math.max(...zs.map(z => z.y + z.h));
        const area = zs.reduce((s, z) => s + z.w * z.h, 0);
        const overlapsOther = this._zones.some((z, i) => !this._selected.has(i) &&
            Math.min(x1, z.x + z.w) - Math.max(x0, z.x) > EPS &&
            Math.min(y1, z.y + z.h) - Math.max(y0, z.y) > EPS);
        if (Math.abs(area - (x1 - x0) * (y1 - y0)) > 1e-3 || overlapsOther)
            return this._setStatus(_("Those zones don't form a rectangle together, so they can't be merged."));

        this._pushUndo();
        const merged = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
        this._zones = this._zones.filter((z, i) => !this._selected.has(i));
        this._zones.splice(Math.min(sel[0], this._zones.length), 0, merged);
        this._selected.clear();
        this._setStatus(null);
        this._render();
    }

    _deleteSelected() {
        if (!this._selected.size)
            return this._setStatus(_('Ctrl+click zones to select them, then press Delete.'));
        if (this._selected.size >= this._zones.length)
            return this._setStatus(_('A layout needs at least one zone.'));
        this._pushUndo();
        this._zones = this._zones.filter((z, i) => !this._selected.has(i));
        this._selected.clear();
        this._setStatus(_("Deleted. Windows can't snap to the empty space; Ctrl+Z to undo."));
        this._render();
    }

    _undoLast() {
        const prev = this._undo.pop();
        if (!prev)
            return this._setStatus(_('Nothing to undo.'));
        this._zones = prev;
        this._selected.clear();
        this._setStatus(null);
        this._render();
    }

    _startOver() {
        this._pushUndo();
        this._zones = [{ x: 0, y: 0, w: 1, h: 1 }];
        this._selected.clear();
        this._setStatus(_('Started over with one zone. Click to split it; Ctrl+Z to undo.'));
        this._render();
    }

    _revert() {
        this._pushUndo();
        this._zones = cloneZones(this._initialZones);
        this._entry.text = this._initialName;
        this._selected.clear();
        this._setStatus(null);
        this._render();
    }

    _save(asNew) {
        const name = this._entry.text.trim();
        if (!name) {
            this._setStatus(_('Give the layout a name first.'));
            return;
        }
        const round = v => Math.round(v * 10000) / 10000;
        const zones = this._zones.map(z => ({ x: round(z.x), y: round(z.y), w: round(z.w), h: round(z.h) }));
        const error = this._onSave({ name, zones }, asNew);
        if (error)
            this._setStatus(error);
        else
            this.close();
    }

    // ---- events ----------------------------------------------------------

    _pointerFrom(event) {
        const [x, y] = event.get_coords();
        const state = event.get_state();
        return {
            x, y,
            shift: (state & Clutter.ModifierType.SHIFT_MASK) !== 0,
            ctrl: (state & Clutter.ModifierType.CONTROL_MASK) !== 0,
        };
    }

    _entryFocused() {
        return global.stage.get_key_focus() === this._entry.clutter_text;
    }

    _onButtonPress(event) {
        if (this._toolbar.contains(event.get_source()))
            return Clutter.EVENT_PROPAGATE;
        if (event.get_button() !== 1)
            return Clutter.EVENT_STOP;

        global.stage.set_key_focus(this.actor);
        const ptr = this._pointerFrom(event);
        this._lastPointer = ptr;
        const divider = ptr.ctrl ? null : this._dividerAt(ptr.x, ptr.y);
        this._press = { x: ptr.x, y: ptr.y, moved: false, divider: null, drag: null };
        if (divider) {
            this._press.divider = divider;
            this._press.drag = {
                orient: divider.orient,
                coord: divider.coord,
                divider,
                group: this._group(divider),
                startZones: cloneZones(this._zones),
            };
        }
        this._updateGuide();
        return Clutter.EVENT_STOP;
    }

    _onMotion(event) {
        const ptr = this._pointerFrom(event);
        this._lastPointer = ptr;
        const press = this._press;
        if (press && Math.hypot(ptr.x - press.x, ptr.y - press.y) > CLICK_SLOP_PX)
            press.moved = true;

        if (press && press.drag && press.moved) {
            const [fx, fy] = this._toFraction(ptr.x, ptr.y);
            this._moveDivider(press.drag, press.drag.orient === 'v' ? fx : fy);
            this._render();
        } else {
            this._updateGuide();
        }
        return Clutter.EVENT_STOP;
    }

    _onButtonRelease(event) {
        const press = this._press;
        if (!press || event.get_button() !== 1)
            return Clutter.EVENT_PROPAGATE;
        this._press = null;
        const ptr = this._pointerFrom(event);
        this._lastPointer = ptr;

        if (press.drag) {
            if (press.moved) {
                this._pushUndo(press.drag.startZones);
                this._setStatus(null);
            }
            this._render();
            return Clutter.EVENT_STOP;
        }

        if (press.moved) {
            this._updateGuide();
            return Clutter.EVENT_STOP;
        }

        const [fx, fy] = this._toFraction(ptr.x, ptr.y);
        const i = this._zoneAt(fx, fy);
        if (i < 0)
            return Clutter.EVENT_STOP;

        if (ptr.ctrl) {
            if (this._selected.has(i))
                this._selected.delete(i);
            else
                this._selected.add(i);
            this._setStatus(this._selected.size > 1
                ? _('Press M to merge the selected zones, or Delete to remove them.') : null);
            this._render();
        } else {
            this._split(i, fx, fy, ptr.shift);
        }
        return Clutter.EVENT_STOP;
    }

    _onKeyPress(event) {
        const sym = event.get_key_symbol();
        const ctrl = (event.get_state() & Clutter.ModifierType.CONTROL_MASK) !== 0;

        if (this._entryFocused()) {
            if (sym === Clutter.KEY_Escape || sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter)
                global.stage.set_key_focus(this.actor);
            return Clutter.EVENT_PROPAGATE;
        }

        if (sym === Clutter.KEY_Escape) {
            if (this._selected.size) {
                this._selected.clear();
                this._setStatus(null);
                this._render();
            } else {
                this.close();
            }
        } else if (sym === Clutter.KEY_m || sym === Clutter.KEY_M) {
            this._merge();
        } else if (sym === Clutter.KEY_Delete || sym === Clutter.KEY_BackSpace) {
            this._deleteSelected();
        } else if (ctrl && (sym === Clutter.KEY_z || sym === Clutter.KEY_Z)) {
            this._undoLast();
        } else if (sym === Clutter.KEY_h || sym === Clutter.KEY_H) {
            this._toolbar.visible = !this._toolbar.visible;
        } else if (sym === Clutter.KEY_Shift_L || sym === Clutter.KEY_Shift_R ||
                   sym === Clutter.KEY_Control_L || sym === Clutter.KEY_Control_R) {
            this._refreshModifiers(sym, true);
        }
        return Clutter.EVENT_STOP;
    }

    _onKeyRelease(event) {
        const sym = event.get_key_symbol();
        if (sym === Clutter.KEY_Shift_L || sym === Clutter.KEY_Shift_R ||
            sym === Clutter.KEY_Control_L || sym === Clutter.KEY_Control_R)
            this._refreshModifiers(sym, false);
        return Clutter.EVENT_STOP;
    }

    // Update the split preview as soon as Shift/Ctrl change, without
    // waiting for the mouse to move.
    _refreshModifiers(sym, down) {
        if (!this._lastPointer)
            return;
        if (sym === Clutter.KEY_Shift_L || sym === Clutter.KEY_Shift_R)
            this._lastPointer.shift = down;
        else
            this._lastPointer.ctrl = down;
        this._updateGuide();
    }
};
