const Main = imports.ui.main;
const Mainloop = imports.mainloop;
const Settings = imports.ui.settings;
const Clutter = imports.gi.Clutter;
const St = imports.gi.St;
const Meta = imports.gi.Meta;
const Cinnamon = imports.gi.Cinnamon;
const GLib = imports.gi.GLib;
const Gio = imports.gi.Gio;
const Gettext = imports.gettext;
const UUID = 'fancy-zones@ben';

const _ = Gettext.gettext;

const ZONE_FILE = GLib.get_home_dir() + '/.config/cinnamon/spices/fancy-zones@ben/zones.json';
const SUPER = Clutter.ModifierType.MOD4_MASK || 64;
const EPS = 1e-4;

let gs = null, pollId = 0;
let overlay = null, editLayer = null;
let editing = false;
let highlightN = 0;
let tree = null;            // guillotine tree: {s:'v'|'h',r,a,b} or leaf {x,y,w,h}
let dragNode = null;        // {axis,pos} while dragging a divider
let dragWin = null, dragging = false, snapZ = null;
let armed = false; let snapKey = ''; let fzPressX = 0, fzPressY = 0, fzRightTap = false, fzTapS = false, fzSuperHeld = false, fzRelDone = false;   // overlay+snap only after right-press joins the drag
let fzIds = [];
let edPressT = 0, edMoved = false, edPressX = 0, edPressY = 0, edPerp = 0, dragTimer = 0;

function init() { gs = new Settings.ExtensionSettings(this, UUID); load(); }
function get(key, dflt) {
    try { let v = gs.getValue(key); return (v == null) ? dflt : v; } catch (e) { return dflt; }
}

/* ---------- geometry ---------- */
function workArea() {
    let mon = Main.layoutManager.primaryMonitor;
    return Main.layoutManager.getWorkAreaForMonitor(0) || mon;
}
function toScreen(c) { let wa = workArea(); return {
    x: Math.round(wa.x + c.x * wa.width), y: Math.round(wa.y + c.y * wa.height),
    w: Math.round(c.w * wa.width), h: Math.round(c.h * wa.height) }; }

/* ---------- tree ---------- */
// node = {s:'v'|'h', r, a, b}; leaf = {} (rect derived by slicing from parent)
const isLeaf = n => !n || n.s === undefined;
function sliceRect(rect, axis, r) {
    if (axis === 'v') return [{ x: rect.x, y: rect.y, w: r - rect.x, h: rect.h },
                              { x: r, y: rect.y, w: rect.x + rect.w - r, h: rect.h }];
    return [{ x: rect.x, y: rect.y, w: rect.w, h: r - rect.y },
            { x: rect.x, y: r, w: rect.w, h: rect.y + rect.h - r }];
}
function leaves(n, rect) {
    rect = rect || { x: 0, y: 0, w: 1, h: 1 };
    if (isLeaf(n)) return [rect];
    let [ra, rb] = sliceRect(rect, n.s, n.r);
    return leaves(n.a, ra).concat(leaves(n.b, rb));
}
function treeContains(n, rect, fx, fy) {
    rect = rect || { x: 0, y: 0, w: 1, h: 1 };
    if (fx < rect.x - EPS || fx > rect.x + rect.w + EPS || fy < rect.y - EPS || fy > rect.y + rect.h + EPS) return false;
    if (isLeaf(n)) return true;
    let [ra, rb] = sliceRect(rect, n.s, n.r);
    return treeContains(n.a, ra, fx, fy) || treeContains(n.b, rb, fx, fy);
}
function splitTree(n, rect, fx, fy, orient) {
    rect = rect || { x: 0, y: 0, w: 1, h: 1 };
    if (isLeaf(n)) {
        if (orient === 'v') { let r = rect.x + rect.w * Math.min(0.95, Math.max(0.05, (fx - rect.x) / rect.w));
            return { s: 'v', r, a: {}, b: {} }; }
        let r = rect.y + rect.h * Math.min(0.95, Math.max(0.05, (fy - rect.y) / rect.h));
        return { s: 'h', r, a: {}, b: {} };
    }
    let [ra, rb] = sliceRect(rect, n.s, n.r);
    if (treeContains(n.a, ra, fx, fy)) return { s: n.s, r: n.r, a: splitTree(n.a, ra, fx, fy, orient), b: n.b };
    if (treeContains(n.b, rb, fx, fy)) return { s: n.s, r: n.r, a: n.a, b: splitTree(n.b, rb, fx, fy, orient) };
    return n;
}
function nodeExtent(n, rect, axis, pos) {
    // perp extent of the node whose divider sits at pos
    rect = rect || { x: 0, y: 0, w: 1, h: 1 };
    if (isLeaf(n)) return null;
    let [ra, rb] = sliceRect(rect, n.s, n.r);
    if (n.s === axis && Math.abs(n.r - pos) < 1e-6)
        return axis === 'v' ? { r: rect, e0: rect.y, e1: rect.y + rect.h } : { r: rect, e0: rect.x, e1: rect.x + rect.w };
    let a = nodeExtent(n.a, ra, axis, pos), b = nodeExtent(n.b, rb, axis, pos);
    return a || b;
}
function dragTree(n, rect, axis, pos0, pos1, o0, o1) {
    rect = rect || { x: 0, y: 0, w: 1, h: 1 };
    if (isLeaf(n)) return n;
    let [ra, rb] = sliceRect(rect, n.s, n.r);
    let a = dragTree(n.a, ra, axis, pos0, pos1, o0, o1), b = dragTree(n.b, rb, axis, pos0, pos1, o0, o1);
    if (n.s === axis && Math.abs(n.r - pos0) <= EPS) {
        let e0 = axis === 'v' ? rect.y : rect.x, e1 = axis === 'v' ? rect.y + rect.h : rect.x + rect.w;
        if (Math.min(e1, o1) - Math.max(e0, o0) > EPS) return { s: axis, r: pos1, a, b };
    }
    return { s: n.s, r: n.r, a, b };
}
function delLine(n, rect, axis, pos, perp) {
    // human semantics: the whole cut at pos disappears. Merge EVERY pair of
    // cells flanking the line (touching-vs-touching across it, or touching
    // vs a cell that crosses it) until no edge at pos remains; all other
    // cuts stay exactly where they are.
    rect = rect || { x: 0, y: 0, w: 1, h: 1 };
    let list = leaves(n, rect);
    const origCount = list.length;
    function touching(c) {
        return axis === 'v'
            ? (Math.abs(c.x - pos) < EPS || Math.abs(c.x + c.w - pos) < EPS)
            : (Math.abs(c.y - pos) < EPS || Math.abs(c.y + c.h - pos) < EPS);
    }
    function crosses(c) {
        return axis === 'v'
            ? (c.x < pos - EPS && c.x + c.w > pos + EPS)
            : (c.y < pos - EPS && c.y + c.h > pos + EPS);
    }
    function side(c) {
        return axis === 'v' ? (c.x + c.w <= pos + EPS ? 0 : 1)
                            : (c.y + c.h <= pos + EPS ? 0 : 1);
    }
    let changed = true, guard = 0;
    while (changed && guard++ < 1000) {
        changed = false;
        for (let i = 0; i < list.length && !changed; i++) {
            if (!touching(list[i])) continue;
            for (let j = i + 1; j < list.length; j++) {
                const A = list[i], B = list[j];
                if (!touching(B)) continue;
                if (touching(A) && touching(B) && side(A) === side(B)) continue;
                if (touching(A) && !crosses(B) && !touching(B)) continue;
                const p0 = axis === 'v' ? Math.max(A.y, B.y) : Math.max(A.x, B.x);
                const p1 = axis === 'v' ? Math.min(A.y + A.h, B.y + B.h)
                                         : Math.min(A.x + A.w, B.x + B.w);
                if (p1 - p0 <= EPS) continue;
                const x0 = Math.min(A.x, B.x), x1 = Math.max(A.x + A.w, B.x + B.w);
                const y0 = Math.min(A.y, B.y), y1 = Math.max(A.y + A.h, B.y + B.h);
                const parts = [];
                if (axis === 'v') {
                    const ov0 = Math.max(A.y, B.y), ov1 = Math.min(A.y + A.h, B.y + B.h);
                    parts.push({ x: x0, y: ov0, w: x1 - x0, h: ov1 - ov0 });
                    if (A.y < ov0 - EPS) parts.push({ x: A.x, y: A.y, w: A.w, h: ov0 - A.y });
                    if (A.y + A.h > ov1 + EPS) parts.push({ x: A.x, y: ov1, w: A.w, h: A.y + A.h - ov1 });
                    if (B.y < ov0 - EPS) parts.push({ x: B.x, y: B.y, w: B.w, h: ov0 - B.y });
                    if (B.y + B.h > ov1 + EPS) parts.push({ x: B.x, y: ov1, w: B.w, h: B.y + B.h - ov1 });
                } else {
                    const ov0 = Math.max(A.x, B.x), ov1 = Math.min(A.x + A.w, B.x + B.w);
                    parts.push({ x: ov0, y: y0, w: ov1 - ov0, h: y1 - y0 });
                    if (A.x < ov0 - EPS) parts.push({ x: A.x, y: A.y, w: ov0 - A.x, h: A.h });
                    if (A.x + A.w > ov1 + EPS) parts.push({ x: ov1, y: A.y, w: A.x + A.w - ov1, h: A.h });
                    if (B.x < ov0 - EPS) parts.push({ x: B.x, y: B.y, w: ov0 - B.x, h: B.h });
                    if (B.x + B.w > ov1 + EPS) parts.push({ x: ov1, y: B.y, w: B.x + B.w - ov1, h: B.h });
                }
                list.splice(j, 1);
                list.splice(i, 1, ...parts);
                changed = true;
                break;
            }
        }
    }
    if (list.length === origCount) return n;   // nothing touched
    return convTree(list);
}

/* ---------- persistence ---------- */
function defaultTree() { return { x: 0, y: 0, w: 1, h: 1 }; }
function convTree(rects) {
    let region = rects.reduce((acc, r) => ({
        x: Math.min(acc.x, r.x), y: Math.min(acc.y, r.y),
        x2: Math.max(acc.x2, r.x + r.w), y2: Math.max(acc.y2, r.y + r.h) }),
        { x: 1, y: 1, x2: 0, y2: 0 });
    region = { x: region.x, y: region.y, w: region.x2 - region.x, h: region.y2 - region.y };
    function cut(rects, reg) {
        if (rects.length === 1) return rects[0];
        for (let axis of ['v', 'h']) {
            let vals = [...new Set(rects.map(r => axis === 'v' ? r.x : r.y))].sort((a, b) => a - b);
            for (let v of vals) {
                if (v <= reg[axis === 'v' ? 'x' : 'y'] + EPS) continue;
                if (v >= (reg[axis === 'v' ? 'x' : 'y'] + reg[axis === 'v' ? 'w' : 'h']) - EPS) continue;
                let lo = rects.filter(r => (axis === 'v' ? r.x + r.w : r.y + r.h) <= v + EPS);
                let hi = rects.filter(r => !lo.includes(r));
                let straddle = hi.filter(r => (axis === 'v' ? r.x : r.y) < v - EPS);
                if (straddle.length) continue;
                if (!lo.length || !hi.length) continue;
                let areaLo = lo.reduce((s, r) => s + r.w * r.h, 0);
                let areaHi = hi.reduce((s, r) => s + r.w * r.h, 0);
                let wantLo = axis === 'v' ? (v - reg.x) * reg.h : reg.w * (v - reg.y);
                let wantHi = axis === 'v' ? (reg.x + reg.w - v) * reg.h : reg.w * (reg.y + reg.h - v);
                if (Math.abs(areaLo - wantLo) > 1e-6 || Math.abs(areaHi - wantHi) > 1e-6) continue;
                let regLo = axis === 'v' ? { x: reg.x, y: reg.y, w: v - reg.x, h: reg.h }
                                         : { x: reg.x, y: reg.y, w: reg.w, h: v - reg.y };
                let regHi = axis === 'v' ? { x: v, y: reg.y, w: reg.x + reg.w - v, h: reg.h }
                                         : { x: reg.x, y: v, w: reg.w, h: reg.y + reg.h - v };
                return { s: axis, r: v, a: cut(lo, regLo), b: cut(hi, regHi) };
            }
        }
        // no exact guillotine cut: chop region in half by center so the
        // canvas never collapses to a single cell
        if (rects.length > 1) {
            let vert = reg.w >= reg.h;
            let mid = vert ? reg.x + reg.w / 2 : reg.y + reg.h / 2;
            let lo = [], hi = [];
            for (let r of rects) {
                let c = vert ? r.x + r.w / 2 : r.y + r.h / 2;
                (c < mid ? lo : hi).push(r);
            }
            if (lo.length && hi.length) {
                let regLo = vert ? { x: reg.x, y: reg.y, w: mid - reg.x, h: reg.h }
                                 : { x: reg.x, y: reg.y, w: reg.w, h: mid - reg.y };
                let regHi = vert ? { x: mid, y: reg.y, w: reg.x + reg.w - mid, h: reg.h }
                                 : { x: reg.x, y: mid, w: reg.w, h: reg.y + reg.h - mid };
                return { s: vert ? 'v' : 'h', r: mid, a: cut(lo, regLo), b: cut(hi, regHi) };
            }
        }
        return rects[0];
    }
    return cut(rects, region);
}
function stripLeafRects(n) {
    if (isLeaf(n)) return {};
    return { s: n.s, r: n.r, a: stripLeafRects(n.a), b: stripLeafRects(n.b) };
}
function load() {
    try {
        let f = Gio.file_new_for_path(ZONE_FILE);
        if (!f.query_exists(null)) { tree = defaultTree(); return; }
        let [ok, bytes] = f.load_contents(null);
        let data = JSON.parse(new TextDecoder().decode(bytes));
        if (data.highlight) highlightN = data.highlight;
        if (data.tree) tree = stripLeafRects(data.tree);
        else if (data.cells && data.cells.length) tree = stripLeafRects(convTree(data.cells));
        else tree = defaultTree();
    } catch (e) { tree = defaultTree(); }
}
function save() {
    try {
        GLib.mkdir_with_parents(GLib.path_get_dirname(ZONE_FILE), 0o755);
        let f = Gio.file_new_for_path(ZONE_FILE);
        f.replace_contents(JSON.stringify({ tree }), null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
    } catch (e) {}
}

/* ---------- shared edges / segments (rect based) ---------- */
function sharedEdges() {
    let cs = leaves(tree);
    let out = [];
    for (let i = 0; i < cs.length; i++) for (let j = i + 1; j < cs.length; j++) {
        let A = cs[i], B = cs[j];
        if (Math.abs(A.x + A.w - B.x) < EPS || Math.abs(B.x + B.w - A.x) < EPS) {
            let y0 = Math.max(A.y, B.y), y1 = Math.min(A.y + A.h, B.y + B.h);
            if (y1 - y0 > EPS) {
                let vx = Math.abs(A.x + A.w - B.x) < EPS ? A.x + A.w : B.x + B.w;
                out.push({ axis: 'v', pos: vx, o0: y0, o1: y1, a: i, b: j });
            }
        }
        if (Math.abs(A.y + A.h - B.y) < EPS || Math.abs(B.y + B.h - A.y) < EPS) {
            let x0 = Math.max(A.x, B.x), x1 = Math.min(A.x + A.w, B.x + B.w);
            if (x1 - x0 > EPS) {
                let hy = Math.abs(A.y + A.h - B.y) < EPS ? A.y + A.h : B.y + B.h;
                out.push({ axis: 'h', pos: hy, o0: x0, o1: x1, a: i, b: j });
            }
        }
    }
    return out;
}
function edgeAt(px, py) {
    let wa = workArea(); if (!wa) return null;
    let best = null, bd = 14;
    let edges = sharedEdges();
    for (let e of edges) {
        if (e.axis === 'v') {
            let sx = wa.x + e.pos * wa.width;
            let d = Math.abs(px - sx);
            if (d <= bd && py >= wa.y + e.o0 * wa.height && py <= wa.y + e.o1 * wa.height) { bd = d; best = e; }
        } else {
            let sy = wa.y + e.pos * wa.height;
            let d = Math.abs(py - sy);
            if (d <= bd && px >= wa.x + e.o0 * wa.width && px <= wa.x + e.o1 * wa.width) { bd = d; best = e; }
        }
    }
    return best;
}

/* ---------- snap overlay ---------- */
function zoneRects() {
    let wa = workArea(); if (!wa) return [];
    return leaves(tree).map(toScreen);
}
function buildOverlay() { if (overlay) return; overlay = new St.Group(); global.top_window_group.add_actor(overlay); }
function box(z, prev) { let w = new St.Widget(); w.set_position(z.x, z.y); w.set_size(z.w, z.h);
    w.set_style('border:2px solid rgba(90,160,250,0.9);background-color:rgba(90,160,250,' + (prev ? 0.25 : 0.15) + ');border-radius:6px;');
    return w; }
function drawSnap(hl) { buildOverlay(); overlay.remove_all_children();
    let hl2 = hl || [];
    for (let z of zoneRects())
        overlay.add_actor(box(z, hl2.some(h => h.x === z.x && h.y === z.y &&
                                               h.w === z.w && h.h === z.h))); }
function hideSnap() { if (overlay) overlay.remove_all_children(); }
global.log('FZDBG libs=' + (Meta.libraries ? Object.keys(Meta.libraries).join(',') : 'none') +
          ' display=' + (typeof Meta.Display) + ' gp=' + (Meta.Display && typeof Meta.Display.get_pointer));
try {
    global.log('FZDBG probe2 display.begin_grab_op=' + typeof global.display.begin_grab_op +
               ' GrabOp=' + typeof Meta.GrabOp +
               ' MOVING=' + (typeof Meta.GrabOp !== 'undefined' ? Meta.GrabOp.MOVING : '?'));
} catch (e) { global.log('FZDBG probe2 FAIL ' + e); }
try {
    let aw = global.get_window_actors();
    let mw = null;
    for (let a of aw) if (a.meta_window && a.meta_window.get_window_type() === 0) mw = a.meta_window;
    let ac = null;
    for (let a of aw) if (a.meta_window && a.meta_window.get_window_type() === 0) ac = a;
    global.log('FZDBG actorkeys=' + (ac ? Object.getOwnPropertyNames(Object.getPrototypeOf(ac)).join(',') : 'none') +
               ' own=' + (ac ? Object.keys(ac).slice(0,20).join(',') : '') +
               ' mw=' + (mw ? mw.get_wm_class() : 'none') +
               ' begin_move=' + (mw ? typeof mw.begin_move : '?') +
               ' make_mode=' + (mw ? typeof mw.make_mode : '?') +
               ' keys=' + (mw ? Object.getOwnPropertyNames(Object.getPrototypeOf(mw)).join(',') : ''));
} catch (e) { global.log('FZDBG probe FAIL ' + e); }
function windowUnder(x, y) {
    // topmost normal window under the point; skip Cinnamon's own helpers
    let best = null; let bestTitle = null;
    let acts = global.get_window_actors();
    for (let i = 0; i < acts.length; i++) {
        let w = acts[i];
        if (!w.meta_window || w.meta_window.get_window_type() !== Meta.WindowType.NORMAL) continue;
        let cls = '';
        try { cls = w.meta_window.get_wm_class() || ''; } catch (e) {}
        // skip only the desktop actor and pid-0 helpers; cinnamon-settings
        // dialogs (Extensions manager, settings windows) ARE grabbable
        if (cls === 'cinnamon' || w.meta_window.get_pid() === 0) continue;
        let mn = false;
        try { mn = !!(w.meta_window.get_minimized && w.meta_window.get_minimized()); } catch (e) {}
        if (mn) continue;
        let on = true;
        try { on = w.meta_window.is_on_screen ? !!w.meta_window.is_on_screen() : true; } catch (e) {}
        if (!on) continue;
        // same workspace only: hidden/other-workspace windows are air
        try {
            let act = global.screen.get_active_workspace
                ? global.screen.get_active_workspace()
                : global.workspace_manager.get_active_workspace();
            let ws = w.meta_window.get_workspace();
            if (ws && act && ws !== act) continue;
        } catch (e) {}
        let r = w.meta_window.get_frame_rect();
        if (x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) {
            best = w.meta_window;
            // title-bar band (~40px top of frame): if the pointer sits on a
            // lower window's title bar while a higher window's body covers it,
            // prefer the window whose title bar the user actually aimed at
            if (y >= r.y && y <= r.y + 40) bestTitle = w.meta_window;
        } }
    return bestTitle || best;
}
const FZTOL = 14;
function hlZones(x, y) {
    let zs = zoneRects();
    let v = zs.filter(z => (Math.abs(z.x + z.w - x) <= FZTOL || Math.abs(z.x - x) <= FZTOL) &&
                           y >= z.y - FZTOL && y <= z.y + z.h + FZTOL);
    let h = zs.filter(z => (Math.abs(z.y + z.h - y) <= FZTOL || Math.abs(z.y - y) <= FZTOL) &&
                           x >= z.x - FZTOL && x <= z.x + z.w + FZTOL);
    if (v.length >= 2) return v;
    if (h.length >= 2) return h;
    let z = zoneAt(x, y);
    return z ? [z] : [];
}
function mergeRect(list) {
    let x1 = Math.min(...list.map(z => z.x)), y1 = Math.min(...list.map(z => z.y));
    let x2 = Math.max(...list.map(z => z.x + z.w)), y2 = Math.max(...list.map(z => z.y + z.h));
    return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}
function zoneAt(x, y) { for (let z of zoneRects()) if (x >= z.x && x <= z.x + z.w && y >= z.y && y <= z.y + z.h) return z; return null; }

/* ---------- editor ---------- */
function renderEditor() {
    if (!editLayer) return;
    editLayer.remove_all_children();
    let wa = workArea(); if (!wa) return;
    let cs = leaves(tree);
    for (let i = 0; i < cs.length; i++) {
        let s = toScreen(cs[i]);
        // inset the fill a few px from the divider lines so the grid
        // lines stay crisp and the color does not bleed to the edges
        const IN = 10;
        let b = new St.Widget();
        b.set_position(s.x + IN, s.y + IN);
        b.set_size(Math.max(1, s.w - 2 * IN), Math.max(1, s.h - 2 * IN));
        b.set_style('background-color:rgba(90,160,250,0.20);');
        editLayer.add_actor(b);
    }
    if (highlightN >= 1 && highlightN <= cs.length) {
        let s = toScreen(cs[highlightN - 1]);
        const INH = 10;
        let hb = new St.Widget();
        hb.set_position(s.x + INH, s.y + INH);
        hb.set_size(Math.max(1, s.w - 2 * INH), Math.max(1, s.h - 2 * INH));
        hb.set_style('background-color:rgba(90,160,250,0.35);border:2px solid rgba(90,160,250,0.9);');
        editLayer.add_actor(hb);
    }
    // draw line segments only where cells really touch; join collinear runs
    let segs = { v: {}, h: {} };
    for (let e of sharedEdges()) {
        let key = e.axis + '@' + e.pos.toFixed(4);
        if (!segs[e.axis][key]) segs[e.axis][key] = [];
        segs[e.axis][key].push([e.o0, e.o1]);
    }
    let num = 0;
    for (let axis of ['v', 'h']) {
        let keys = Object.keys(segs[axis]).sort((a, b) =>
            parseFloat(a.split('@')[1]) - parseFloat(b.split('@')[1]));
        for (let key of keys) {
            let list = segs[axis][key].sort((a, b) => a[0] - b[0]);
            let runs = [];
            for (let sg of list) {
                if (runs.length && sg[0] - runs[runs.length - 1][1] <= EPS)
                    runs[runs.length - 1][1] = Math.max(runs[runs.length - 1][1], sg[1]);
                else runs.push([sg[0], sg[1]]);
            }
            let pos = parseFloat(key.split('@')[1]);
            for (let r of runs) {
                num++;
                let lab = new St.Label({ text: String(num) });
                lab.set_style('font-size:22px;font-weight:bold;color:#cfe4ff;');
                if (axis === 'v')
                    lab.set_position(wa.x + pos * wa.width + 6,
                                     wa.y + (r[0] + r[1]) / 2 * wa.height - 10);
                else
                    lab.set_position(wa.x + (r[0] + r[1]) / 2 * wa.width - 8,
                                     wa.y + pos * wa.height - 26);
                editLayer.add_actor(lab);
                let w = new St.Widget();
                if (axis === 'v') {
                    let s = toScreen({ x: pos, y: r[0], w: 0, h: r[1] - r[0] });
                    w.set_position(s.x - 1, s.y); w.set_size(3, s.h);
                } else {
                    let s = toScreen({ x: r[0], y: pos, w: r[1] - r[0], h: 0 });
                    w.set_position(s.x, s.y - 1); w.set_size(s.w, 3);
                }
                w.set_style('background-color:rgba(255,214,64,0.95);');
                editLayer.add_actor(w);
            }
        }
    }
    // operation guide, bottom-right corner of the canvas
    const HELP = '画布操作指导\n' +
        '点击格子空白处 = 在该点切一刀（按 Shift = 换垂直方向）\n' +
        '快速点击黄线 = 删除这一根线\n' +
        'Shift+点击黄线 = 删除该线并在点击点转90度切新线\n' +
        '按住黄线拖动 = 移动这根线\n' +
        '中键 = 清空画布（回到一整块）\n' +
        '拖拽触发模式在设置里选：左键拖+Super点按触发 / 左键拖+右键点按触发\n' +
        'Super+` = 开关本编辑器（进/出）；右键 = 保存并退出';
    let help = new St.Label({ text: HELP });
    help.set_style('font-size:17px;color:#cfe4ff;' +
        'background-color:rgba(0,0,0,0.62);' +
        'border:1px solid rgba(90,160,250,0.5);border-radius:10px;' +
        'padding:14px 18px;');
    let hw = 680, hh = 260;
    help.set_position(wa.x + wa.width - hw - 24, wa.y + wa.height - hh - 24);
    help.set_size(hw, hh);
    editLayer.add_actor(help);
}
function enterEdit() {
    if (editing) return; editing = true;
    editLayer = new St.Widget({ reactive: true });
    let wa = workArea(); editLayer.set_position(wa.x, wa.y); editLayer.set_size(wa.width, wa.height);
    editLayer.set_style('background-color:rgba(0,0,0,0.25);');
    global.top_window_group.add_actor(editLayer);
    let stage = global.get_stage();
    try { global.set_stage_input_mode(Cinnamon.StageInputMode.FULLSCREEN); } catch (e) {}
    fzIds = [ stage.connect('button-press-event', onEditPress),
              stage.connect('motion-event', onEditMotion),
              stage.connect('button-release-event', onEditRelease) ];
    renderEditor();
}
function exitEdit() {
    if (!editing) return; editing = false; save();
    opLogPush({ ev: 'exit', cells: treeSnap() });
    let stage = global.get_stage();
    try { global.set_stage_input_mode(Cinnamon.StageInputMode.NORMAL); } catch (e) {}
    try { for (let id of fzIds) stage.disconnect(id); } catch (e) {}
    fzIds = [];
    dragNode = null;
    if (dragTimer) { Mainloop.source_remove(dragTimer); dragTimer = 0; }
    if (editLayer) { editLayer.destroy(); editLayer = null; }
}
const FZ_UUID = 'fancy-zones@ben';
const FZ_EXT_DIR = GLib.build_filenamev([global.userdatadir, 'extensions', FZ_UUID]);
const OPLOG = GLib.build_filenamev([GLib.get_user_config_dir(), 'cinnamon', 'spices', FZ_UUID, 'oplog.jsonl']);
let opLog = [];
function treeSnap() {
    return leaves(tree).map(c => [+c.x.toFixed(4), +c.y.toFixed(4), +c.w.toFixed(4), +c.h.toFixed(4)]);
}
function opLogPush(o) {
    o.t = Date.now();
    opLog.push(o);
    if (opLog.length > 800) opLog = opLog.slice(-800);
    try {
        let f = Gio.file_new_for_path(OPLOG);
        f.replace_contents(JSON.stringify(opLog, null, 1), null, false, 0, null);
    } catch (e) {}
}
function onEditPress(actor, ev) {
    let pt = global.get_pointer(); let x = pt[0], y = pt[1], mods = pt[2];
    if (ev.get_button() === 3) { exitEdit(); return true; }
    if (ev.get_button() === 2) {
        // middle click: wipe the canvas back to a single cell
        tree = defaultTree();
        global.log('FZDBG CLEAR canvas');
        opLogPush({ ev: 'clear', cells: treeSnap() });
        renderEditor();
        return true;
    }
    let shift = !!(mods & Clutter.ModifierType.SHIFT_MASK);
    let wa = workArea(); if (!wa) return true;
    let fx = (x - wa.x) / wa.width, fy = (y - wa.y) / wa.height;
    edPressT = Date.now(); edMoved = false; edPressX = x; edPressY = y;
    let e = edgeAt(x, y);
    global.log('FZDBG press at '+x+','+y+' edge='+(e?(e.axis+'@'+e.pos.toFixed(3)):'none')+' editing='+editing);
    if (e && shift) {
        // one gesture = two steps: delete this line, then cut a new
        // perpendicular line through the clicked point
        let perp0 = e.axis === 'v' ? fy : fx;
        tree = delLine(tree, null, e.axis, e.pos, perp0);
        let orient = e.axis === 'v' ? 'h' : 'v';
        tree = splitTree(tree, null, fx, fy, orient);
        global.log('FZDBG TURN ' + e.axis + '@' + e.pos.toFixed(4) +
                   ' -> ' + orient + ' at ' + fx.toFixed(3) + ',' + fy.toFixed(3));
        opLogPush({ ev: 'turn', axis: e.axis, pos: e.pos, fx: +fx.toFixed(4),
                    fy: +fy.toFixed(4), orient, cells: treeSnap() });
        renderEditor();
        return true;
    }
    if (e) {
        let perp = e.axis === 'v' ? fy : fx;
        edPerp = perp;
        dragNode = { axis: e.axis, pos: e.pos, cur: e.pos, o0: e.o0, o1: e.o1 };
        if (!dragTimer) dragTimer = Mainloop.timeout_add(16, dragTick);
        opLogPush({ ev: 'press', x, y, edge: e.axis + '@' + e.pos.toFixed(4), cells: treeSnap() });
        return true;
    }
    let orient = autoOrient(fx, fy);
    if (shift) orient = orient === 'v' ? 'h' : 'v';
    global.log('FZDBG SPLIT '+fx.toFixed(3)+','+fy.toFixed(3)+' orient='+orient);
    tree = splitTree(tree, null, fx, fy, orient);
    opLogPush({ ev: 'split', fx: +fx.toFixed(4), fy: +fy.toFixed(4), orient, cells: treeSnap() });
    renderEditor();
    return true;
}
function autoOrient(fx, fy) {
    // orientation by the leaf under the pointer, compared in PIXEL shape
    // (fractions lie on a 3440x1440 screen: a square fraction cell is wide)
    let wa = workArea();
    let cw = wa ? wa.width : 16, ch = wa ? wa.height : 9;
    let cs = leaves(tree);
    for (let c of cs) if (fx >= c.x && fx <= c.x + c.w && fy >= c.y && fy <= c.y + c.h)
        return c.w * cw > c.h * ch ? 'v' : 'h';
    return 'v';
}
function onEditMotion(actor, ev) {
    let pt = global.get_pointer();
    if (Math.abs(pt[0] - edPressX) > 6 || Math.abs(pt[1] - edPressY) > 6) edMoved = true;
    return true;
}
function dragTick() {
    if (!dragNode) return true;
    let pt = global.get_pointer();
    // self-release if the button is no longer held (release event may be lost)
    if (!(pt[2] & Clutter.ModifierType.BUTTON1_MASK)) {
        Mainloop.source_remove(dragTimer); dragTimer = 0;
        dragNode = null;
        renderEditor();
        return true;
    }
    let wa = workArea(); if (!wa) return true;
    let pos = dragNode.axis === 'v' ? (pt[0] - wa.x) / wa.width : (pt[1] - wa.y) / wa.height;
    pos = Math.min(0.98, Math.max(0.02, pos));
    if (Math.abs(pos - dragNode.cur) > 1e-5) {
        global.log('FZDBG tick ' + dragNode.axis + ' ' + dragNode.cur.toFixed(4) + '->' + pos.toFixed(4) + ' o=' + dragNode.o0.toFixed(3) + ',' + dragNode.o1.toFixed(3));
        tree = dragTree(tree, null, dragNode.axis, dragNode.cur, pos, dragNode.o0, dragNode.o1);
        dragNode.cur = pos;
        renderEditor();
    }
    return true;
}
function onEditRelease(actor, ev) {
    if (dragTimer) { Mainloop.source_remove(dragTimer); dragTimer = 0; }
    if (dragNode && !edMoved && (Date.now() - edPressT) < 400) {
        global.log('FZDBG DEL '+dragNode.axis+'@'+dragNode.pos+' perp='+edPerp);
        tree = delLine(tree, null, dragNode.axis, dragNode.cur, edPerp);
        opLogPush({ ev: 'del', axis: dragNode.axis, pos: +dragNode.cur.toFixed(4), cells: treeSnap() });
        dragNode = null;
        renderEditor();
        return true;
    }
    if (dragNode)
        opLogPush({ ev: 'dragend', axis: dragNode.axis, from: +dragNode.pos.toFixed(4),
                    to: +dragNode.cur.toFixed(4), cells: treeSnap() });
    renderEditor();
    dragNode = null;
    return true;
}

/* ---------- window drag-snap ---------- */
let grabOffX = 0, grabOffY = 0, winW = 0, winH = 0, dragMoveId = 0;
let tickN = 0;
function mods1() { return global.get_pointer()[2]; }
function dragMoveTick() {
    if (!dragWin) return true;
    let pt = global.get_pointer();
    // right mode: native move is frozen (RESIZING) after the right tap, so
    // the extension is the sole writer and translates at 16ms
    if (get('modifier', 'left') !== 'right') return true;
    let nx = pt[0] - grabOffX, ny = pt[1] - grabOffY;
    try { dragWin.move_resize_frame(false, nx, ny, winW, winH); } catch (e) {}
    return true;
}
let moveViaMeta = false;
function dragCleanup() {
    if (dragMoveId) { Mainloop.source_remove(dragMoveId); dragMoveId = 0; }
    dragging = false; dragWin = null; snapZ = null; armed = false;
    hideSnap();
}
// real right-button state from XInput2 raw events (cinnamon's event mask
// never sees button 3 while the WM move grab owns the pointer)
let pipeB3 = false;
let fzBtnSub = null;
let fzBtnPos = 0;
function fzParseBtn() {
    try {
        let f = Gio.File.new_for_path('/tmp/fzbtn.txt');
        if (!f.query_exists(null)) return;
        let info = f.query_info('standard::size', 0, null);
        let size = info.get_size();
        if (size <= fzBtnPos) return;              // nothing new
        let [ok, contents] = f.load_contents(null);
        if (!ok) return;
        let full = '';
        for (let i = 0; i < contents.length; i++) full += String.fromCharCode(contents[i]);
        if (full.length < fzBtnPos) fzBtnPos = 0;   // file truncated
        let txt = full.slice(fzBtnPos);
        fzBtnPos = full.length;
        global.log('FZDBG fzparse chunk=' + txt.length + ' pipeB3=' + pipeB3);
        for (let line of txt.split('\n')) {
            let m = line.match(/^button (press|release)\s+(\d+)/);
            if (!m) continue;
            if (m[2] === '3') pipeB3 = (m[1] === 'press');
        }
    } catch (e) { global.log('FZDBG fzparse FAIL ' + e); }
}
function dataInputStreamRead(stream, n) {
    let bytes = stream.read_bytes_sync(n, null);
    let out = [];
    if (bytes) for (let i = 0; i < bytes.length; i++) out.push(bytes[i]);
    return out;
}
let fzkbdPos = 0; let fzkbdSuper = false; let fzkbdLatch = false; let fzLastFire = 0; let fzkbdOther = false;
function fzParseKbd() {
    try {
        let f = Gio.File.new_for_path('/tmp/fzkbd.txt');
        if (!f.query_exists(null)) return;
        let sz = f.query_info('standard::size', 0, null).get_size();
        if (sz <= fzkbdPos) return;
        let [ok, contents] = f.load_contents(null);
        if (!ok) return;
        let full = '';
        for (let i = 0; i < contents.length; i++) full += String.fromCharCode(contents[i]);
        if (full.length < fzkbdPos) fzkbdPos = 0;
        let chunk = full.slice(fzkbdPos);
        fzkbdPos = full.length;
        for (let line of chunk.split('\n')) {
            let m = line.match(/key (press|release)\s+(\d+)/);
            if (!m) continue;
            let code = parseInt(m[2]);
            if (code === 133 || code === 134) {
                let wasSuper = fzkbdSuper;
                fzkbdSuper = (m[1] === 'press');
                if (m[1] === 'press' && !wasSuper) fzkbdOther = false;
                if (m[1] === 'release') {
                    fzkbdLatch = false;
                    // Super tap = menu: handed back to cinnamon native isModifierTap.
                    // (extension used to invoke the menu applet callback directly;
                    //  removed 2027-01-01 per user request to test native path.)
                }
                continue;
            }
            if (m[1] === 'press') fzkbdOther = true;
            if (fzNativeGrave) continue;
            if ((code === 31 || code === 49) && m[1] === 'release') fzkbdLatch = false;
            if ((code === 31 || code === 49) && m[1] === 'press') {
                if (fzkbdSuper && !fzkbdLatch) {
                    let now = Date.now();
                    if (now - fzLastFire < 180) continue;
                    fzLastFire = now;
                    fzkbdLatch = true;
                    global.log('FZDBG hotkey fired (kbd super+grave)');
                    if (editing) exitEdit(); else enterEdit();
                    global.log('FZDBG editor now ' + editing);
                }
            }
        }
    } catch (e) {}
}
function fzSpawnBtn() {
    fzBtnPos = 0;
    try {
        fzBtnSub = new Gio.Subprocess({
            argv: ['/bin/sh', '-c',
                ': > /tmp/fzbtn.txt; : > /tmp/fzkbd.txt; ' +
                'pkill -x xinput 2>/dev/null; pkill -x fzkbd 2>/dev/null; ' +
                '"' + FZ_EXT_DIR + '/fzkbd" >> /tmp/fzkbd.txt & ' +
                'echo $$ > /tmp/fzbtn.pid; ' +
                // monitor every slave pointer device: ids differ per machine,
                // so discover them at spawn time instead of hardcoding
                'for pid in $(xinput list 2>/dev/null | grep -E "slave[[:space:]]+pointer" ' +
                '| sed -n "s/.*id=\\([0-9]*\\).*/\\1/p"); do ' +
                'xinput test $pid 2>/dev/null | grep --line-buffered button >> /tmp/fzbtn.txt & ' +
                'done; ' +
                'wait'],
            flags: Gio.SubprocessFlags.NONE });
        fzBtnSub.init(null);
    } catch (e) {}
}
let fzGrabWin = null;
function fzReissue(w) {
    Mainloop.timeout_add(0, () => {
        let p2 = global.get_pointer();
        if (!(p2[2] & Clutter.ModifierType.BUTTON1_MASK)) return false;
        try {
            global.display.begin_grab_op(w, Meta.GrabOp.MOVING, false, true, 1, 0,
                global.get_current_time(), p2[0], p2[1]);
        } catch (e) {}
        return false;
    });
}
function fzOnGrabBegin(display, screen, window, op) {
    if (!window) return;
    global.log('FZDBG gb op=' + op + ' cls=' + window.get_wm_class());
    if (window.window_type !== Meta.WindowType.NORMAL) return;
    if (window.get_pid() === 0) return;
    if (op === Meta.GrabOp.RESIZING && fzGrabWin === window) { fzReissue(window); return; }
    if (op !== Meta.GrabOp.MOVING) return;
    if (dragWin === window && dragging) return;   // re-issued grab: keep armed
    fzGrabWin = window; dragWin = window; dragging = true;
    snapZ = null;
    let p0 = global.get_pointer();
    fzPressX = p0[0]; fzPressY = p0[1]; fzRightTap = false; fzTapS = false;
}
function fzOnGrabEnd(display, screen, window, op) {
    if (!window) return;
    global.log('FZDBG ge op=' + op + ' cls=' + window.get_wm_class());
    if (op !== Meta.GrabOp.MOVING) return;
    if (fzGrabWin && window !== fzGrabWin) return;
    let pt = global.get_pointer();
    if (pt[2] & Clutter.ModifierType.BUTTON1_MASK) { fzReissue(fzGrabWin); return; }
    let hl = hlZones(pt[0], pt[1]);
    let z = hl.length >= 2 ? mergeRect(hl) : (hl.length ? hl[0] : null);
    if (z && armed && get('snap-on-release', true)) {
        let w = fzGrabWin;
        Mainloop.timeout_add(100, () => {
            try { w.move_resize_frame(false, z.x, z.y, z.w, z.h); } catch (e) {}
            return false;
        });
    }
    // per-drag toggle: armed dies with the drag; every new drag starts off
    dragCleanup();
    fzGrabWin = null;
}
let pendingWin = null;
let lastStKey = '';
let prevB3 = false;
let prevSup = false;
let fzLastWin = null;
let prevB1 = false;
let pendOffX = 0, pendOffY = 0, pendingWinUsed = false;
function poll() {
    fzParseBtn();
    fzParseKbd();
    let pt;
    try { pt = global.get_pointer(); }
    catch (e) {
        if (!global.fzGpErr) { global.fzGpErr = 1; global.log('FZDBG get_pointer FAIL ' + e); }
        return true;
    }
    let x = pt[0], y = pt[1], mods = pt[2];
    let btn1 = !!(mods & Clutter.ModifierType.BUTTON1_MASK);
    // server-side pointer state (XQueryPointer mask) is the source of truth
    // for the right button: raw xinput streams go deaf while a move grab owns
    // the pointer on frameless windows (Telegram); the state bit does not.
    let b3 = !!(mods & Clutter.ModifierType.BUTTON3_MASK) || pipeB3;
    let trig = get('modifier', 'left');
    let active = trig === 'left' ? btn1 :
                 trig === 'super' ? (btn1 && !!((mods & SUPER))) :
                 (btn1 && b3);
    if (btn1 && !prevB1) {
        pendingWin = windowUnder(x, y);
        try { if (pendingWin) pendingWin.activate(); } catch (e) {}
        fzPressX = x; fzPressY = y; fzRightTap = false; fzTapS = false; snapKey = ''; fzSuperHeld = false;
        fzRelDone = false;
        if (pendingWin) {
            let r = pendingWin.get_frame_rect();
            pendOffX = x - r.x; pendOffY = y - r.y;
            pendingWinUsed = true;
        }
    }
    let relEdge = prevB1 && !btn1;
    if (dragging && !prevB3 && b3 && btn1) {
        // right press on the decoration opens a cinnamon popup menu whose
        // grab hijacks pointer motion; close it asynchronously (a.close()
        // blocks the poll for seconds if called inline)
        Mainloop.timeout_add(0, () => {
            try {
                let stack = [global.stage];
                while (stack.length) {
                    let a = stack.pop();
                    let cn = (a.constructor && a.constructor.name) || '';
                    if (/menu/i.test(cn) && typeof a.close === 'function' &&
                        a.get_mapped && a.get_mapped())
                        a.close();
                    let ch = a.get_children ? a.get_children() : [];
                    for (let c of ch) stack.push(c);
                }
            } catch (e) {}
            return false;
        });
    }
    if (dragging && prevB3 && !b3 && btn1 && dragWin) {
        // right button released mid-drag: muffin left us in RESIZING with the
        // window frozen; re-issue MOVING anchored at the pointer so native
        // translation resumes
        let t2 = global.get_current_time();
        try {
            global.display.begin_grab_op(dragWin, Meta.GrabOp.MOVING, false, true, 1, 0,
                t2, x, y);
            global.log('FZDBG reissue MOVING at ' + x + ',' + y);
        } catch (e) { global.log('FZDBG reissue FAIL ' + e); }
    }
    let sup = !!(mods & SUPER);
    let b3Rise = b3 && !prevB3;
    let supRiseE = sup && !prevSup;
    prevSup = sup;
    prevB3 = b3;
    prevB1 = btn1;
    let stKey = btn1 + ',' + b3 + ',' + dragging + ',' + armed;
    if (stKey !== lastStKey) {
        global.log('FZDBG st ' + stKey + ' at ' + x + ',' + y);
        lastStKey = stKey;
    }
    if (dragging && active && trig === 'left') armed = true;
    // trigger tap TOGGLES the zone snap: 1st tap on, 2nd tap off (free drag)
    if (btn1 && b3Rise && trig === 'right') {
        armed = !armed; fzRightTap = armed; snapKey = '';
        global.log('FZDBG toggle right -> ' + armed);
    }
    if (btn1 && supRiseE && trig === 'super') {
        armed = !armed; fzTapS = armed; snapKey = '';
        global.log('FZDBG toggle super -> ' + armed);
    }
    if (dragging && sup) fzSuperHeld = true;
    if (relEdge && !fzRelDone) {
        fzRelDone = true;
        let hl = hlZones(x, y);
        let z = hl.length >= 2 ? mergeRect(hl) : (hl.length ? hl[0] : null);
        global.log('FZDBG rel armed=' + armed + ' drag=' + dragging + ' n=' + hl.length +
                   ' z=' + JSON.stringify(z) + ' snapset=' + get('snap-on-release', true) +
                   ' edges=' + leaves(tree).map(q => q.x + ',' + q.y + ',' + q.w + ',' + q.h).join(' | '));
        let pw = dragWin || pendingWin || fzLastWin;
        let moved = Math.hypot(x - fzPressX, y - fzPressY) > 40;
        let trigOk = trig === 'right' ? fzRightTap
                   : trig === 'super' ? fzTapS
                   : moved;
        global.log('FZDBG relgate trig=' + trig + ' tapR=' + fzRightTap + ' tapS=' + fzTapS +
                   ' sup=' + fzSuperHeld + ' moved=' + moved + ' ok=' + trigOk +
                   ' pw=' + (pw ? pw.get_wm_class() : 'NULL') +
                   ' pend=' + (pendingWin ? pendingWin.get_wm_class() : 'NULL') +
                   ' drag=' + (dragWin ? dragWin.get_wm_class() : 'NULL'));
        if (z && trigOk && get('snap-on-release', true) && pw) {
            let w = pw; let zz = z;
            global.log('FZDBG snap pin ' + zz.x + ',' + zz.y + ',' + zz.w + ',' + zz.h);
            Mainloop.timeout_add(120, () => {
                let t0 = Date.now();
                let id = Mainloop.timeout_add(16, () => {
                    if (Date.now() - t0 > 300) {
                        Mainloop.source_remove(id);
                        try {
                            let fr = w.get_frame_rect();
                            global.log('FZDBG pin end rect ' + fr.x + ',' + fr.y + ',' +
                                       fr.width + ',' + fr.height);
                        } catch (e) {}
                        return false;
                    }
                    try { w.move_frame(zz.x, zz.y); } catch (e) {}
                    try { w.move_resize_frame(false, zz.x, zz.y, zz.w, zz.h); } catch (e) {}
                    return true;
                });
                return false;
            });
        }
        dragCleanup();
        fzLastWin = null;
        return true;
    }
    if (btn1 && !dragging && active) {
        let w = pendingWinUsed ? pendingWin : windowUnder(x, y);
        if (!w) {
            let dump = global.get_window_actors().map(a => {
                let cls = '?', r = null, m = -1, v = -1;
                try { cls = String(a.meta_window.get_wm_class()); } catch (e) {}
                try { r = a.meta_window.get_frame_rect(); } catch (e) {}
                try { m = a.get_mapped() ? 1 : 0; } catch (e) {}
                try { v = a.get_visible() ? 1 : 0; } catch (e) {}
                return cls + ':' + (r ? r.x + ',' + r.y + ',' + r.width + ',' + r.height : 'nor') +
                       ':m' + m + 'v' + v;
            }).join(' ');
            global.log('FZDBG grab NULL at ' + x + ',' + y + ' | ' + dump);
        }
        if (w && w.get_pid() !== 0 && w.window_type === Meta.WindowType.NORMAL) {
            dragging = true; dragWin = w; snapZ = null; armed = true;
            fzPressX = x; fzPressY = y;
            if (!fzRightTap && !fzTapS) { /* keep toggle state */ }
            let r = w.get_frame_rect();
            winW = r.width; winH = r.height;
            grabOffX = pendOffX; grabOffY = pendOffY;
            fzLastWin = w;
            if (trig === 'right' && !dragMoveId)
                dragMoveId = Mainloop.timeout_add(16, dragMoveTick);
            let rr = null;
            try { let q = w.get_frame_rect(); rr = q.x + ',' + q.y + ',' + q.width + ',' + q.height; } catch (e) {}
            global.log('FZDBG drag grab ' + w.get_wm_class() + ' at ' + x + ',' + y +
                       ' trig=' + trig + ' mods=' + mods + ' b3=' + b3 +
                       ' rect=' + rr + ' pend=' + (pendingWinUsed ? 'used' : 'fresh'));
        }
        pendingWinUsed = false;
    }
    if (dragging && armed && get('show-overlay', true)) {
        let hl = hlZones(x, y);
        let key = hl.map(z => z.x + ',' + z.y + ',' + z.w + ',' + z.h).join('|');
        if (hl.length && key !== snapKey) { snapKey = key; drawSnap(hl); }
    } else if (!armed) {
        hideSnap();
    }
    return true;
}
function pollOverlay() {
    if (!armed) return true;
    if (!dragging) return;
    if (!get('show-overlay', true)) return;
    let pt = global.get_pointer();
    let z = zoneAt(pt[0], pt[1]);
    if (z && (snapZ === null || z.x !== snapZ.x || z.y !== snapZ.y ||
              z.w !== snapZ.w || z.h !== snapZ.h)) {
        snapZ = z; drawSnap(z);
    }
}

// cinnamon 6.8.7 bug: menu applet registers overlay-key as "Super_L::Super_R"
// but only the Super_R half ever reaches the keybinding table (commit queue
// drops the L half). Re-register the L half with the applet's own callback.
function fzFixOverlayL() {
    try {
        let km = Main.keybindingManager;
        let cb = null;
        for (let [k, v] of km.applet_bindings) {
            if (k.indexOf('menu@cinnamon.org::overlay-key') !== 0) continue;
            for (let [id, f] of v) if (typeof f === 'function') cb = f;
        }
        if (!cb) return false;
        km.addHotKey('fz-overlay-super-l', 'Super_L', cb);
        global.log('FZDBG overlay Super_L re-registered');
        return true;
    } catch (e) { global.log('FZDBG overlay fix FAIL ' + e); return false; }
}
let fzFixTries = 0;
function fzFixLoop() {
    if (fzFixOverlayL()) return;
    if (++fzFixTries < 10) Mainloop.timeout_add_seconds(2, fzFixLoop);
}

let fzNativeGrave = true;
function enable() {
    load();
    fzSpawnBtn();

    if (fzNativeGrave) {
        Main.keybindingManager.addHotKey('fz-edit-key', '<Super>grave', () => {
            if (editing) exitEdit(); else enterEdit();
            global.log('FZDBG editor now ' + editing + ' (native grave)');
        });
    }

    fzFixTries = 0;
    Mainloop.timeout_add_seconds(2, fzFixLoop);

    pollId = Mainloop.timeout_add(50, poll);
    global.display.connect('grab-op-begin', fzOnGrabBegin);
    global.display.connect('grab-op-end', fzOnGrabEnd);
}
function disable() {
    if (pollId) { Mainloop.source_remove(pollId); pollId = 0; }
    try {
        global.display.disconnect('grab-op-begin', fzOnGrabBegin);
        global.display.disconnect('grab-op-end', fzOnGrabEnd);
    } catch (e) {}
    try {
        let [ok, contents] = Gio.File.new_for_path('/tmp/fzbtn.pid').load_contents(null);
        if (ok) {
            let pid = parseInt(String.fromCharCode.apply(null, contents).trim(), 10);
            if (pid > 0) {
                let sp = new Gio.Subprocess({ argv: ['/bin/kill', '-TERM', '-' + pid],
                    flags: Gio.SubprocessFlags.NONE });
                sp.init(null);
            }
        }
    } catch (e) {}
    Main.keybindingManager.removeHotKey('fz-edit');
    if (editing) exitEdit();
    hideSnap(); if (overlay) { overlay.destroy(); overlay = null; }
    dragging = false; dragWin = null; dragNode = null;
    if (dragTimer) { Mainloop.source_remove(dragTimer); dragTimer = 0; }
}