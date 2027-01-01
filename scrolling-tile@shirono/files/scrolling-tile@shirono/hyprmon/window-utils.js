/* window-utils.js */
// utility functions for windows

const Main = imports.ui.main;
const Panel = imports.ui.panel;
const Meta = imports.gi.Meta;
const Mainloop = imports.mainloop;
const GLib = imports.gi.GLib;

// Monotonic clock in microseconds, used only by the hot-path counters.
// Guarded so the module still loads under the unit-test stub (no GLib there).
const nowUs = () => ((GLib && typeof GLib.get_monotonic_time === 'function') ? GLib.get_monotonic_time() : Date.now() * 1000);
  
// Per-monitor move/resize correction (learned).
// Some stacked-monitor layouts end up applying a consistent translation when calling move_resize_frame().
// We learn (dx,dy) per monitor by observing actual frame rects after a move.
let _moveAdjustByMon = Object.create(null); // monIndex -> { dx:number, dy:number }

// v0.701: hot-path counters. Counting is unconditional (integer increments only);
// nothing is logged unless the external-hook `dump-stats` action asks for it.
const PERF = {
    moves: 0,                 // move_resize_frame calls actually issued
    skippedSame: 0,           // realized rect already within SNAP_TOL => no move
    readbacksScheduled: 0,    // delayed readback sources created
    readbacksRan: 0,           // delayed readbacks that actually executed
    retryPos: 0,               // resize-increment position-loss retries
    tileCleanups: 0,           // untile / set_tile_mode / tile calls actually made
    tileCleanupsSkipped: 0,    // skipped because the window was already TileMode.NONE
    unmaximizeCalls: 0,        // unmaximize calls, already gated on the actual flags
    noopUs: 0,                 // microseconds spent by no-op calls (the check only)
    tileCleanupUs: 0,          // microseconds spent by the tile-mode cleanup block
    moveUs: 0,                 // microseconds spent by the move calls themselves
    readbackUs: 0,             // microseconds spent inside delayed readback callbacks
    abOff: false               // A/B switch: true restores the pre-v0.701 hot path
};

// Exact-equality version of the no-op test (pre-v0.701 behavior). Exported so the
// difference between the two is testable: they disagree exactly where grid-constrained
// windows live, which is what the A/B measurement measures.
function isAtRectExact(clientRect, rect) {
    return clientRect.x === Math.round(rect.x) &&
        clientRect.y === Math.round(rect.y) &&
        clientRect.width === Math.max(1, Math.round(rect.width)) &&
        clientRect.height === Math.max(1, Math.round(rect.height));
}

function setPerfAB(off) {
    PERF.abOff = !!off;
}

function resetPerfStats() {
    for (const k of Object.keys(PERF)) {
        if (k === 'abOff') continue;
        PERF[k] = 0;
    }
}
const SNAP_TOL = 2; // px: a realized rect this close to the target needs no move

// v0.701: no-op test used by snapToRect. Measured, this is not the win it was
// assumed to be: when a retile recomputes an unchanged layout the windows already sit
// exactly on their target, so exact equality held anyway. It only helps near-misses,
// and it cannot help a grid-constrained window whose target width is not a multiple of
// its resize increment (gnome-terminal: target 926, realizes 902). Cheap either way
// (~8us per call), so it stays as the more robust test.
function isAtRect(current, rect, tol = SNAP_TOL) {
    if (!current || !rect) return false;
    const t = Math.max(0, Math.floor(Number(tol) || 0));
    return Math.abs(current.x - rect.x) <= t &&
        Math.abs(current.y - rect.y) <= t &&
        Math.abs(current.width - rect.width) <= t &&
        Math.abs(current.height - rect.height) <= t;
}

function getPerfStats() {
    return PERF;
}

// Shared monotonic clock (microseconds) so application.js can time the same hot path.
function perfNowUs() {
    return nowUs();
}
 
// ---- coordinate normalization (stacked monitors can expose negative x/y, while window coords may be rebased) ----
let _coordSig = '';
let _coordShift = { dx: 0, dy: 0 };

function _rectContains(outer, inner, eps = 2) {
    if (!outer || !inner) return false;
    const e = Math.max(0, Math.floor(Number(eps) || 0));
    return (
        inner.x >= outer.x - e &&
        inner.y >= outer.y - e &&
        (inner.x + inner.width) <= (outer.x + outer.width) + e &&
        (inner.y + inner.height) <= (outer.y + outer.height) + e
    );
}

function _getMonitorGeometries() {
    const out = [];
    try {
        const n = global.display.get_n_monitors();
        for (let i = 0; i < n; i++) {
            const g = global.display.get_monitor_geometry(i);
            out.push({ x: g.x, y: g.y, width: g.width, height: g.height });
        }
    } catch (e) {}
    return out;
}

function _computeCoordShift() {
    const geoms = _getMonitorGeometries();
    const sig = geoms.map(g => `${g.x},${g.y},${g.width},${g.height}`).join('|');
    if (sig && sig === _coordSig) return _coordShift;
    _coordSig = sig;

    _coordShift = { dx: 0, dy: 0 };
    if (!geoms.length) return _coordShift;

    let minX = 0, minY = 0;
    for (const g of geoms) { minX = Math.min(minX, g.x); minY = Math.min(minY, g.y); }
    const cand = { dx: minX < 0 ? -minX : 0, dy: minY < 0 ? -minY : 0 };
    if (cand.dx === 0 && cand.dy === 0) return _coordShift;

    // Validate shift against real windows: if shifted monitor boxes contain more windows than raw boxes, enable shift.
    let okRaw = 0, okShift = 0, total = 0;
    try {
        const actors = global.get_window_actors ? global.get_window_actors() : [];
        for (const a of actors) {
            const w = a && a.meta_window ? a.meta_window : null;
            if (!w || w.window_type !== Meta.WindowType.NORMAL) continue;
            let mon = null; try { mon = w.get_monitor(); } catch (e) {}
            if (mon === null || mon < 0 || mon >= geoms.length) continue;
            let fr = null; try { fr = w.get_frame_rect(); } catch (e) {}
            if (!fr) continue;
            total++;
            const rawBox = geoms[mon];
            const shiftedBox = { x: rawBox.x + cand.dx, y: rawBox.y + cand.dy, width: rawBox.width, height: rawBox.height };
            if (_rectContains(rawBox, fr, 6)) okRaw++;
            if (_rectContains(shiftedBox, fr, 6)) okShift++;
        }
    } catch (e) {}

    // Require a clear win to avoid breaking setups that *do* use negative coords natively.
    if (total > 0) {
        // Old threshold (okShift > okRaw + 3) fails when there are only a few windows.
        const need = Math.max(1, Math.ceil(total * 0.6));
        if (okShift >= need && okShift > okRaw) _coordShift = cand;
    }
    return _coordShift;
}

function _applyCoordShift(rect) {
    const s = _computeCoordShift();
    if (!rect || (!s.dx && !s.dy)) return rect;
    return { x: rect.x + s.dx, y: rect.y + s.dy, width: rect.width, height: rect.height };
}

// get the screen area excluding the panels
function getUsableScreenArea(displayIdx) {
    // If we received a display index number, get the geometry
    if (typeof displayIdx !== 'number') {
        global.logError('getUsableScreenArea: displayIdx is not a number');
        return null;
    }

    // Prefer compositor-provided work area (handles stacked monitors + struts correctly).
    try {
        if (global.display && typeof global.display.get_work_area_for_monitor === 'function') {
            const wa = global.display.get_work_area_for_monitor(displayIdx);
            return _applyCoordShift({ x: wa.x, y: wa.y, width: wa.width, height: wa.height });
        }
    } catch (e) {}
    try {
        // Some Muffin/Mutter builds expose get_monitor_workarea()
        if (global.display && typeof global.display.get_monitor_workarea === 'function') {
            const wa = global.display.get_monitor_workarea(displayIdx);
            return _applyCoordShift({ x: wa.x, y: wa.y, width: wa.width, height: wa.height });
        }
    } catch (e) {}
    try {
        // Shell-style layout manager API (best-effort)
        if (Main && Main.layoutManager && typeof Main.layoutManager.getWorkAreaForMonitor === 'function') {
            const wa = Main.layoutManager.getWorkAreaForMonitor(displayIdx);
            return _applyCoordShift({ x: wa.x, y: wa.y, width: wa.width, height: wa.height });
        }
    } catch (e) {}

    // Fallback: old panel-based approach
    const display = global.display.get_monitor_geometry(displayIdx);

    let top = display.y;
    let bottom = display.y + display.height;
    let left = display.x;
    let right = display.x + display.width;

    // Get panels for this display
    for (let panel of Main.panelManager.getPanelsInMonitor(displayIdx)) {
        if (!panel.isHideable()) {
            switch (panel.panelPosition) {
                case Panel.PanelLoc.top:
                    top += panel.height;
                    break;
                case Panel.PanelLoc.bottom:
                    bottom -= panel.height;
                    break;
                case Panel.PanelLoc.left:
                    // left/right panels should use width; some objects expose width, fallback to height
                    left += (panel.width !== undefined ? panel.width : panel.height);
                    break;
                case Panel.PanelLoc.right:
                    right -= (panel.width !== undefined ? panel.width : panel.height);
                    break;
            }
        }
    }

    let width = Math.max(0, right - left);
    let height = Math.max(0, bottom - top);
    return _applyCoordShift({ x: left, y: top, width: width, height: height });
}
 
// shrink a rect by outerGap on all sides (clamped)
function applyOuterGapToArea(area, outerGapPx) {
    const g = Math.max(0, Math.floor(Number(outerGapPx) || 0));
    if (!area) return null;
    return {
        x: area.x + g,
        y: area.y + g,
        width: Math.max(0, area.width - g * 2),
        height: Math.max(0, area.height - g * 2),
    };
}

// usable work area for tiling (panels excluded, then outer gap applied)
function getTilingWorkArea(displayIdx, outerGapPx) {
    const usable = getUsableScreenArea(displayIdx);
    return applyOuterGapToArea(usable, outerGapPx);
}

function _safeBool(value, fallback = false) {
    return typeof value === 'boolean' ? value : fallback;
}

function _workspaceIndexOfWindow(w) {
    try {
        const ws = w && w.get_workspace ? w.get_workspace() : null;
        if (ws && typeof ws.index === 'function') return ws.index();
        if (ws && typeof ws.get_workspace_index === 'function') return ws.get_workspace_index();
    } catch (e) {}
    return null;
}

// Fullscreen state. Muffin exposes it as the `fullscreen` GObject property
// AND as an is_fullscreen() method (windowMenu.js reads both), so check both.
// The strip treats a fullscreen window as OUT of the tileable set: while it
// is fullscreen the strip re-flows without it (the pure-shrink guard keeps
// orderIdent intact), and the returning window re-merges by identity rank
// into its old slot — that is the Super+F toggle's "back to normal size".
function isFullscreen(metaWindow) {
    if (!metaWindow) return false;
    try {
        if (_safeBool(metaWindow.fullscreen, false)) return true;
        if (typeof metaWindow.is_fullscreen === 'function' && metaWindow.is_fullscreen()) return true;
    } catch (e) {}
    return false;
}

// All tileability gates EXCEPT the minimized one. The scrolling engine needs
// this: a window the engine minimized itself (it hangs off the work area) must
// keep its slot in the strip order, so it is a strip candidate even while
// minimized — but a window the USER minimized is out of the strip entirely.
function isWindowTileableExcludingMinimized(metaWindow) {
    if (!metaWindow) return false;

    try {
        // only normal app windows
        if (metaWindow.window_type !== Meta.WindowType.NORMAL) return false;

        // skip fullscreen
        if (isFullscreen(metaWindow)) return false;

        // skip taskbar-less / special windows
        if (_safeBool(metaWindow.skip_taskbar, false)) return false;

        // skip sticky (shows on all workspaces) by default
        if (typeof metaWindow.is_on_all_workspaces === 'function' && metaWindow.is_on_all_workspaces()) return false;

        // skip transient/dialog-attached windows
        if (typeof metaWindow.get_transient_for === 'function' && metaWindow.get_transient_for()) return false;
        if (typeof metaWindow.is_attached_dialog === 'function' && metaWindow.is_attached_dialog()) return false;

        return true;
    } catch (e) {
        global.logError(`hyprmon: isWindowTileableExcludingMinimized error: ${e}`);
        return false;
    }
}

function isMinimized(metaWindow) {
    if (!metaWindow) return false;
    try {
        if (_safeBool(metaWindow.minimized, false)) return true;
        if (typeof metaWindow.is_minimized === 'function' && metaWindow.is_minimized()) return true;
    } catch (e) {}
    return false;
}

// can_minimize is a METHOD on Meta.Window (windowMenu.js, gestures/actions.js),
// not a property. Windows that refuse minimization (some dialogs, override-redirect
// leftovers) keep the old lower/park behavior instead.
function canMinimize(metaWindow) {
    if (!metaWindow) return false;
    try {
        if (typeof metaWindow.can_minimize === 'function') return !!metaWindow.can_minimize();
    } catch (e) {}
    return false;
}

function isWindowTileable(metaWindow) {
    if (!metaWindow) return false;
    if (isMinimized(metaWindow)) return false;
    return isWindowTileableExcludingMinimized(metaWindow);
}

function listAllMetaWindows() {
    const actors = global.get_window_actors ? global.get_window_actors() : [];
    const wins = [];
    for (const a of actors) {
        const w = a && a.meta_window ? a.meta_window : null;
        if (w) wins.push(w);
    }
    return wins;
}

// list candidate windows on a workspace; optionally restrict to one monitor
function listTilingCandidates(workspaceIndex, monitorIndex = null) {
    const all = listAllMetaWindows();
    const out = [];

    for (const w of all) {
        if (!isWindowTileable(w)) continue;

        const wsIdx = _workspaceIndexOfWindow(w);
        if (wsIdx === null || wsIdx !== workspaceIndex) continue;

        if (monitorIndex !== null) {
            try {
                if (w.get_monitor && w.get_monitor() !== monitorIndex) continue;
            } catch (e) {
                continue;
            }
        }

        out.push(w);
    }

    return out;
}

// Apply inner gaps to a rect while keeping outer gap exact:
// - rects that touch workArea edges do NOT get inner-gap padding on that edge
function applyInnerGapsToRect(rect, workArea, innerGapPx) {
    if (!rect || !workArea) return rect;
    const g = Math.max(0, Math.floor(Number(innerGapPx) || 0));
    if (g <= 0) return rect;

    const EPS = 1; // tolerate rounding
    const halfA = Math.floor(g / 2);
    const halfB = Math.ceil(g / 2);

    const atLeft = Math.abs(rect.x - workArea.x) <= EPS;
    const atTop = Math.abs(rect.y - workArea.y) <= EPS;
    const atRight = Math.abs((rect.x + rect.width) - (workArea.x + workArea.width)) <= EPS;
    const atBottom = Math.abs((rect.y + rect.height) - (workArea.y + workArea.height)) <= EPS;

    const padL = atLeft ? 0 : halfA;
    const padT = atTop ? 0 : halfA;
    const padR = atRight ? 0 : halfB;
    const padB = atBottom ? 0 : halfB;

    return {
        x: rect.x + padL,
        y: rect.y + padT,
        width: Math.max(0, rect.width - padL - padR),
        height: Math.max(0, rect.height - padT - padB),
    };
}

function applyInnerGapsToRects(rects, workArea, innerGapPx) {
    return (rects || []).map(r => applyInnerGapsToRect(r, workArea, innerGapPx));
}

// Snap window to a node in the layout
function snapToRect(metaWindow, rect) {
    if (!metaWindow || !rect) {
        global.logError('No metaWindow or rect');
        return;
    }

    const _t0 = nowUs();
    let clientRect = metaWindow.get_frame_rect();
    // Check if window is already at desired position and size (v0.701: within
    // tolerance, so grid-constrained windows are not re-moved on every retile).
    // The A/B switch uses the old exact-equality test so the same workload can be
    // run under both behaviours.
    const atRect = PERF.abOff ? isAtRectExact(clientRect, rect) : isAtRect(clientRect, rect);
    if (atRect) {
        PERF.skippedSame++;
        PERF.noopUs += nowUs() - _t0;
        return;
    }
 
    // If the window is maximized, Mutter will often ignore move/resize requests.
    // For autotiling workspaces, we force it back to a "normal" state first.
    try {
        // Unmaximize
        const maxH = _safeBool(metaWindow.maximized_horizontally, false);
        const maxV = _safeBool(metaWindow.maximized_vertically, false);
        if ((maxH || maxV) && typeof metaWindow.unmaximize === 'function') {
            PERF.unmaximizeCalls++;
            // Prefer BOTH if available; otherwise try H|V
            if (Meta.MaximizeFlags && Meta.MaximizeFlags.BOTH !== undefined) {
                metaWindow.unmaximize(Meta.MaximizeFlags.BOTH);
            } else if (Meta.MaximizeFlags) {
                const flags =
                    (maxH ? Meta.MaximizeFlags.HORIZONTAL : 0) |
                    (maxV ? Meta.MaximizeFlags.VERTICAL : 0);
                metaWindow.unmaximize(flags);
            } else {
                // fallback: call without flags if some builds allow it
                metaWindow.unmaximize(0);
            }
        }
    } catch (e) {
        // non-fatal; still attempt move/resize
    }

    // v0.682: best-effort to undo "tiled-to-side" / snapping state.
    // Some Muffin/Mutter builds keep a tile mode that can resist move_resize_frame(),
    // especially after keyboard snap-to-half-screen.
    // v0.701: only when the window is actually in a tile mode. Each of these calls
    // makes Muffin re-evaluate size hints and constrain, so a plain window should
    // pay nothing. When tile_mode cannot be read the old best-effort behavior is
    // kept (a stale tile state must still be cleared).
    const _t1 = nowUs();
    try {
        let tm = null;
        if (Meta.TileMode && Meta.TileMode.NONE !== undefined) {
            try { tm = metaWindow.tile_mode; } catch (e) { tm = null; }
        }
        const staleTile = PERF.abOff || (tm === null || tm === undefined) || (tm !== Meta.TileMode.NONE);
        if (staleTile) {
            PERF.tileCleanups++;
            if (typeof metaWindow.untile === 'function') {
                try { metaWindow.untile(); } catch (e) {}
            }
            if (typeof metaWindow.set_tile_mode === 'function' && Meta.TileMode && Meta.TileMode.NONE !== undefined) {
                try { metaWindow.set_tile_mode(Meta.TileMode.NONE); } catch (e) {}
            }
            if (typeof metaWindow.tile === 'function' && Meta.TileMode && Meta.TileMode.NONE !== undefined) {
                try { metaWindow.tile(Meta.TileMode.NONE); } catch (e) {}
            }
        } else {
            PERF.tileCleanupsSkipped++;
        }
    } catch (e) {}
    PERF.tileCleanupUs += nowUs() - _t1;
 
    // Determine monitor for per-monitor correction (best effort).
    let mon = null;
    try { if (typeof metaWindow.get_monitor === 'function') mon = metaWindow.get_monitor(); } catch (e) {}
    if (!Number.isFinite(mon)) mon = null;

    let adj = null;
    if (mon !== null) {
        adj = _moveAdjustByMon[String(mon)] || { dx: 0, dy: 0 };
        // keep sane bounds
        adj.dx = Number(adj.dx) || 0;
        adj.dy = Number(adj.dy) || 0;
        if (Math.abs(adj.dx) > 20000) adj.dx = 0;
        if (Math.abs(adj.dy) > 20000) adj.dy = 0;
    }

    const x = Math.round(rect.x);
    const y = Math.round(rect.y);
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));

    // Apply learned correction (request = desired - adj).
    const reqX0 = (adj ? (x - Math.round(adj.dx)) : x);
    const reqY0 = (adj ? (y - Math.round(adj.dy)) : y);

    // v0.699: user_op=true is required for off-screen protrusion (Muffin
    // clamps user_op=false moves to the monitor geometry). Known quirk: for
    // windows whose WM_NORMAL_HINTS declare a resize increment
    // (gnome-terminal's character grid), this combined call applies the
    // grid-constrained SIZE but DISCARDS the requested POSITION (position-only
    // user_op=true moves are honored — reproduced live). The delayed readback
    // below detects that fingerprint (realized size != requested size AND
    // position off) and issues one position-only retry.
    //
    // Live-verified limit: even with user_op=true Muffin keeps a minimum band
    // (~75px) of the window on the CURRENT monitor, so a target that starts
    // fully off-view realizes with a thin sliver at the screen edge instead of
    // vanishing. The caller lowers those windows, so the sliver past the
    // neighbour's edge is the only visible part — the geometric overlap with the
    // neighbour stays hidden (the tolerated park state).
    const _t2 = nowUs();
    try {
        PERF.moves++;
        metaWindow.move_resize_frame(true, reqX0, reqY0, w, h);
    } catch (e) {}
    PERF.moveUs += nowUs() - _t2;

    // Learn/adjust if the WM applied a translation (very common in stacked-monitor weirdness).
    // Fix: read back after a short delay (Muffin applies moves asynchronously — reading
    // immediately learned stale errors) and CAP the correction. Without the cap, windows
    // that reject moves entirely (e.g. steamwebhelper) poisoned the shared per-monitor
    // correction with huge errors, offsetting every later placement on that monitor
    // (the "snap back to the old position" bug).
    try {
        if (mon !== null) {
            const ADJ_CAP = 48; // a legitimate WM translation is small; bigger is garbage
            PERF.readbacksScheduled++;
            // The body is a function so its own cost is measured even when it exits
            // early — the early exits are the common case.
            const readbackOnce = function () {
                try {
                    const fr2 = metaWindow.get_frame_rect();
                    if (!fr2) return false;
                    const errX = Math.round(fr2.x - x);
                    const errY = Math.round(fr2.y - y);

                    // v0.699: resize-increment position-loss retry. Fingerprint
                    // of the Muffin quirk above: realized size differs from the
                    // request (grid-constrained) AND the position is off. Fix:
                    // one position-only follow-up at the realized (grid-valid)
                    // size. Runs BEFORE the realizable gate because the affected
                    // target can legitimately be off-view; skips adjustment
                    // learning this round so the position-loss error cannot
                    // poison the per-monitor correction.
                    if ((Math.abs(errX) > 20 || Math.abs(errY) > 20) &&
                        (fr2.width !== w || fr2.height !== h) &&
                        Math.abs(errX) <= 20000 && Math.abs(errY) <= 20000) {
                        try {
                            PERF.retryPos++;
                            metaWindow.move_resize_frame(true, reqX0, reqY0, fr2.width, fr2.height);
                        } catch (e) {}
                        return false;
                    }

                    // v0.692: Muffin clamps programmatic geometry to the CURRENT
                    // monitor. A desired rect that does not fit (overflow-mode
                    // off-view windows, crossing windows) is clamped BY DESIGN;
                    // the readback error is then a clamp artifact, not a WM
                    // translation. Learning from it poisons the per-monitor
                    // correction (it hit the cap and shifted every in-view
                    // placement left), so skip learn AND decay in that case.
                    let realizable = true;
                    try {
                        const mg = global.display.get_monitor_geometry(mon);
                        if (mg && (x < mg.x || y < mg.y ||
                                x + w > mg.x + mg.width || y + h > mg.y + mg.height)) {
                            realizable = false;
                        }
                    } catch (e) {}
                    if (!realizable) return false;

                    const bigEnough = (Math.abs(errX) > 20) || (Math.abs(errY) > 20);
                    // Ignore absurd errors (window rejected the move / moved itself).
                    const sane = (Math.abs(errX) <= ADJ_CAP * 4) && (Math.abs(errY) <= ADJ_CAP * 4);

                    if (bigEnough && sane) {
                        // err = actual - desired = (T - adj). Move adj toward T, capped.
                        const alpha = 0.65;
                        adj.dx = Math.max(-ADJ_CAP, Math.min(ADJ_CAP, (Number(adj.dx) || 0) + errX * alpha));
                        adj.dy = Math.max(-ADJ_CAP, Math.min(ADJ_CAP, (Number(adj.dy) || 0) + errY * alpha));
                        _moveAdjustByMon[String(mon)] = adj;
                        // NOTE: no retry move here. The delayed readback runs
                        // outside the geometry-signal suppression window, so a
                        // retry triggers position-changed -> retile -> learn
                        // loops (retile storm). The next retile places windows
                        // with the updated correction instead.
                    } else if (adj && !bigEnough && sane) {
                        // Slowly decay correction when it no longer seems needed.
                        const decay = 0.85;
                        adj.dx *= decay;
                        adj.dy *= decay;
                        if (Math.abs(adj.dx) < 0.5) adj.dx = 0;
                        if (Math.abs(adj.dy) < 0.5) adj.dy = 0;
                        _moveAdjustByMon[String(mon)] = adj;
                    }
                } catch (e) {}
                return false;
            };
            Mainloop.timeout_add(150, () => {
                PERF.readbacksRan++;
                const _t3 = nowUs();
                const r = readbackOnce();
                PERF.readbackUs += nowUs() - _t3;
                return r;
            });
        }
    } catch (e) {}
}

// Export the module
module.exports = {
    getUsableScreenArea,
    getTilingWorkArea,
    applyOuterGapToArea,
    applyInnerGapsToRect,
    applyInnerGapsToRects,
    listAllMetaWindows,
    isWindowTileable,
    isWindowTileableExcludingMinimized,
    isFullscreen,
    isMinimized,
    canMinimize,
    listTilingCandidates,
    snapToRect,
    isAtRect,
    isAtRectExact,
    getPerfStats,
    perfNowUs,
    setPerfAB,
    resetPerfStats
}; 
/* window-utils.js END */