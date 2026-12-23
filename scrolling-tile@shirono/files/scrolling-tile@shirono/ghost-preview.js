/* ghost-preview.js */
// Static ghost previews for engine-minimized scrolling-strip windows.
//
// When the engine minimizes a strip window whose tile hangs off the work area
// (protruding onto the neighbouring monitor, or off-view on an overflow side),
// the window disappears from the screen. The ghost keeps its place: a clone of
// the window's compositor actor — decorations included, exactly as it appears —
// clipped to the work-area slice the window would occupy, parented on
// global.overlay_group, the same layer Cinnamon's expo uses for window clones.
// The ghost is a reactive click target: activating it hands the key back to the
// engine, which unminimizes the window, pans the strip and focuses it
// ("transit into").
//
// Capture choice: the ghost's window is minimized immediately after capture, and
// a live Clutter.Clone tracks its source — the minimize animation clips the
// source, so the clone renders truncated (title-bar min/max/close sliced). The
// primary path is therefore a ONE-SHOT static snapshot via
// Cinnamon.util_get_content_for_window_actor() (the same util Cinnamon's
// windowManager uses to freeze a window during size-change animations): it bakes
// the frame rect into a Clutter.Canvas that no longer follows the source, so the
// decorations stay whole. It falls back to Cinnamon's WindowUtils.getCloneOrContent()
// (live clone for seen windows, texture actor otherwise) only when the util is
// unavailable.
//
// The static snapshot is frame-sized with its top-left on the visible frame, so
// it is landed directly on the frame rect (no shadow-margin offset). The live-clone
// fallback keeps the source's natural (buffer) size and is offset by (buffer -
// frame) so the visible frame lands on the target rect (workspace.js refreshClone).
// Either way the ghost box sits at the slice rect and the box's clip-to-allocation
// shows only the slice.

const Clutter = imports.gi.Clutter;
const Main = imports.ui.main;
const Cinnamon = imports.gi.Cinnamon;

// Marker outline: a parked slot's ghost can clip to a near-featureless slice
// of the window (a dark nav rail, an empty margin) and read like a dead pixel
// column rather than a marker. The box therefore carries a thin accent outline
// (2px, theme accent when the ui.theme exposes one) so it always LOOKS like an
// intentional marker. Observed 2026-12-18: a 54px lane showing Brave's dark
// left rail was indistinguishable from a broken screen column.
const BORDER_PX = 2;
function accentColor() {
    // Cinnamon's theme accent when the ui.theme exposes one (its own code
    // reads e.g. imports.ui.theme's accent for panel highlights).
    try {
        const Theme = imports.ui.theme;
        if (Theme && typeof Theme.getAccentColor === 'function') return Theme.getAccentColor();
    } catch (e) {}
    // Clutter.Color.from_string is STATIC here and returns [success, color]
    // (magnifier.js:499); the instance .from_string does not exist — that
    // mistake threw and silently dropped the outline (observed 17:02 log).
    try {
        const [ok, c] = Clutter.Color.from_string('rgba(255, 255, 255, 0.85)');
        if (ok) return c;
    } catch (e) {}
    // Channels are 0..255 in this binding (main.js:386); ~85% white.
    return new Clutter.Color({ red: 255, green: 255, blue: 255, alpha: 217 });
}

// Slices narrower/shorter than this are not worth a click target.
const MIN_SLICE_PX = 4;

// Intersection of two rects, or null when they do not overlap.
function intersectRect(a, b) {
    if (!a || !b) return null;
    const x = Math.max(a.x, b.x);
    const y = Math.max(a.y, b.y);
    const right = Math.min(a.x + a.width, b.x + b.width);
    const bottom = Math.min(a.y + a.height, b.y + b.height);
    if (right - x < 1 || bottom - y < 1) return null;
    return { x, y, width: right - x, height: bottom - y };
}

function findWindowActor(metaWindow) {
    try {
        const actors = global.get_window_actors ? global.get_window_actors() : [];
        for (const a of actors) {
            if (a && a.meta_window === metaWindow) return a;
        }
    } catch (e) {}
    return null;
}

class GhostPreview {
    constructor() {
        this._ghosts = Object.create(null); // key -> { box, clone, window }
        // Set by the engine: (key) => void, fired on ghost activation.
        this.onActivate = null;
    }

    get count() {
        return Object.keys(this._ghosts).length;
    }

    has(key) {
        return !!this._ghosts[String(key)];
    }

    windowOf(key) {
        const g = this._ghosts[String(key)];
        return g ? g.window : null;
    }

    // v0.747 DEBUG: dump every live ghost's on-screen placement — the slice
    // it was laid out for and the actor's current allocation. Lets a live
    // test aim a click at a ghost without guessing the planner geometry.
    debugDump() {
        const out = [];
        for (const k in this._ghosts) {
            const g = this._ghosts[k];
            let box = null;
            try {
                box = { x: g.box.get_x(), y: g.box.get_y(), width: g.box.get_width(), height: g.box.get_height() };
            } catch (e) {}
            out.push({ key: k, slice: g.slice || null, box });
        }
        return out;
    }

    // Create (or refresh) the ghost for `key`.
    //  - `slice`: the work-area-clipped rect the window occupies on screen.
    //    A null/empty slice removes any existing ghost (nothing to show).
    //  - `target`: the window's full strip rect; the clone content is aligned
    //    to it so the visible slice matches the window's position.
    // Returns true when a ghost is on screen afterwards.
    ensure(key, metaWindow, slice, target) {
        const k = String(key);
        if (!slice || slice.width < MIN_SLICE_PX || slice.height < 1) {
            this.destroy(k);
            return false;
        }

        let g = this._ghosts[k];
        if (g && g.window === metaWindow) {
            this._place(g, slice, target);
            return true;
        }

        this.destroy(k);
        const actor = findWindowActor(metaWindow);
        if (!actor) return false;

        let clone = null;
        let isStatic = false;
        // Prefer a one-shot static snapshot. A live Clutter.Clone tracks its
        // source actor, and this ghost's window is minimized immediately after
        // capture — the minimize animation clips the source, so the clone renders
        // truncated (title-bar min/max/close sliced). Cinnamon's own size-change
        // freeze uses Cinnamon.util_get_content_for_window_actor(): it bakes the
        // window at a rect into a Clutter.Canvas that no longer follows the
        // source, so the decorations stay whole. Fall back to the live clone /
        // texture path only when the util is unavailable.
        try {
            const fr = metaWindow.get_frame_rect();
            if (typeof Cinnamon.util_get_content_for_window_actor === 'function'
                && fr && fr.width > 0 && fr.height > 0) {
                const content = Cinnamon.util_get_content_for_window_actor(actor, fr);
                if (content) {
                    clone = new Clutter.Actor({ content });
                    isStatic = true;
                }
            }
        } catch (e) {
            clone = null;
        }
        if (!clone) {
            try {
                let seen = false;
                try {
                    seen = !!(Main.wm && typeof Main.wm.windowSeen === 'function'
                        && Main.wm.windowSeen(metaWindow));
                } catch (e) {}
                if (seen) {
                    clone = new Clutter.Clone({ source: actor });
                } else {
                    const tex = (typeof actor.get_texture === 'function') ? actor.get_texture() : null;
                    if (tex) clone = new Clutter.Actor({ content: tex });
                }
            } catch (e) {
                clone = null;
            }
        }
        if (!clone) return false;

        const box = new Clutter.Actor();
        try {
            box.name = `tile-ghost-${k}`;
            box.set_reactive(true);
            box.set_clip_to_allocation(true);
        } catch (e) {}

        box.add_actor(clone);
        // Accent outline (four thin bars; the box is resized in _place, which
        // re-lays them out). Non-reactive: the box itself is the click target.
        const borders = [];
        try {
            const col = accentColor();
            for (let i = 0; i < 4; i++) {
                const b = new Clutter.Rectangle({ color: col, reactive: false });
                box.add_actor(b);
                borders.push(b);
            }
        } catch (e) {}
        try {
            global.overlay_group.add_actor(box);
        } catch (e) {
            try { box.destroy(); } catch (e2) {}
            return false;
        }

        try {
            box.connect('button-release-event', (actor, event) => {
                try {
                    if (event && typeof event.get_button === 'function' && event.get_button() !== 1)
                        return true; // left click only
                } catch (e) {}
                if (this.onActivate) this.onActivate(k);
                return true;
            });
        } catch (e) {}

        g = { box, clone, window: metaWindow, isStatic, borders };
        this._ghosts[k] = g;
        this._place(g, slice, target);
        return true;
    }

    // Re-lay the accent outline to the box's current allocation.
    _layoutBorders(g) {
        if (!g.borders || !g.borders.length) return;
        const w = Math.max(1, g.box.get_width());
        const h = Math.max(1, g.box.get_height());
        const [top, bottom, left, right] = g.borders;
        top.set_position(0, 0); top.set_size(w, BORDER_PX);
        bottom.set_position(0, h - BORDER_PX); bottom.set_size(w, BORDER_PX);
        left.set_position(0, 0); left.set_size(BORDER_PX, h);
        right.set_position(w - BORDER_PX, 0); right.set_size(BORDER_PX, h);
    }

    _place(g, slice, target) {
        try {
            // Remember the slice rect: v0.724 Super+drop hit-tests the drop
            // point against it (aim at what you see — a drop centered on a
            // ghost slice reorders against that window).
            g.slice = { x: slice.x, y: slice.y, width: slice.width, height: slice.height };
            g.box.set_position(slice.x, slice.y);
            g.box.set_size(Math.max(1, Math.floor(slice.width)), Math.max(1, Math.floor(slice.height)));
            let fr = null;
            try { fr = g.window.get_frame_rect(); } catch (e) {}
            let ox, oy;
            if (g.isStatic && fr) {
                // Static snapshot path: util_get_content_for_window_actor baked
                // the window's FRAME region at its real size (top-left == the
                // frame's), so there is no shadow-margin inset to compensate.
                //
                // Place the content on the TARGET slot rect — where the window
                // would sit if restored — NOT on the live frame position. The
                // minimize pass skips the park move for slots whose majority
                // lands on another monitor (cross-monitor guard, engine.js), so
                // the live frame is wherever the user left the window; aligning
                // to it rendered the wrong slice content (observed: Nemo's ghost
                // showed its LEFT edge instead of the slot's right sliver, plus a
                // vertical offset from the manual y). When the window WAS parked
                // on its slot (the normal path) target == frame, so this is
                // identical to the old behavior. Keep the baked real size (no
                // scaling); the slice clips the content.
                const anchor = (target && Number.isFinite(target.x) && Number.isFinite(target.y))
                    ? target : fr;
                ox = anchor.x - slice.x;
                oy = anchor.y - slice.y;
                // Scale the baked real-size content to the SLOT dimensions so
                // the window's edges land exactly on the slot's edges: a window
                // wider than its slot (observed: frame 505 vs slot 496) had its
                // rightmost pixels clipped by the slice, cutting the close
                // button. Parked windows have frame == slot, so this is a no-op
                // there; the small scale on the in-place path is imperceptible.
                const cw = (Number.isFinite(anchor.width) && anchor.width > 0) ? anchor.width : fr.width;
                const chh = (Number.isFinite(anchor.height) && anchor.height > 0) ? anchor.height : fr.height;
                try { g.clone.set_size(Math.max(1, Math.floor(cw)), Math.max(1, Math.floor(chh))); } catch (e) {}
                g.clone.set_position(ox, oy);
            } else {
                // Live-clone path: the clone keeps the source actor's NATURAL
                // (buffer) size, whose top-left sits up-left of the visible frame
                // by the CSD shadow margin. Offset by (buffer - frame) so the
                // VISIBLE frame lands on the target rect (workspace.js refreshClone).
                let dx = 0;
                let dy = 0;
                try {
                    const br = g.window.get_buffer_rect();
                    dx = br.x - fr.x;
                    dy = br.y - fr.y;
                } catch (e) {}
                ox = (target && Number.isFinite(target.x)) ? (target.x - slice.x + dx) : dx;
                oy = (target && Number.isFinite(target.y)) ? (target.y - slice.y + dy) : dy;
                g.clone.set_position(ox, oy);
            }
            this._layoutBorders(g);
        } catch (e) {}
    }

    // v0.724: the on-screen slice rect of the ghost for `key`, or null when
    // no ghost is showing. Callers use this to hit-test pointer drops against
    // minimized windows' visible slivers.
    sliceOf(key) {
        const g = this._ghosts[String(key)];
        return (g && g.slice) ? g.slice : null;
    }

    destroy(key) {
        const k = String(key);
        const g = this._ghosts[k];
        if (!g) return;
        delete this._ghosts[k];
        try { g.box.destroy(); } catch (e) {}
    }

    destroyAll() {
        for (const k of Object.keys(this._ghosts)) this.destroy(k);
    }
}

module.exports = { GhostPreview, findWindowActor, intersectRect };
/* ghost-preview.js END */