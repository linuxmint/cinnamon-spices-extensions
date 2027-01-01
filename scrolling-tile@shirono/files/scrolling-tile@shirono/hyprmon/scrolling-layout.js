/* scrolling-layout.js — horizontal strip layout for hyprmon's per-monitor
 * "scrolling" mode (toggle with scrollingToggleHotkey, e.g. Super+L).
 *
 * Tiled windows sit in a single horizontal row in stable order, each taking
 * the full work-area height. The VISIBLE columns (visible = min(columns, N))
 * always fill the work area exactly — no wasted empty column — so one window
 * fills the screen and more give a pannable strip. The strip pans so the
 * focused window stays in view (clamped like a list scroller).
 *
 * Width overrides (v0.689): a window the user manually resized keeps that
 * width (passed in via `widthOverrides`, keyed by window key, in px). The
 * unfixed visible windows share whatever is left of the work area; if the
 * overrides alone overflow (or undershoot) the visible area they are scaled
 * proportionally so the visible columns still fill it exactly.
 *
 * Containment (park mode, default): windows outside the viewport are NEVER
 * placed off the monitor (on multi-monitor setups that would make Muffin
 * reassign them to the neighboring monitor). Instead they are pinned exactly
 * on top of the leftmost/rightmost visible window and reported in
 * `offscreenKeys` so the caller can lower them out of sight.
 *
 * Overflow mode (v0.692, `mode: 'overflow'`) — Omarchy-style, anchor-first:
 *   - ANCHOR FIRST: the focused window's rect is computed exactly — fully
 *     visible when possible, panned by the smallest motion from the previous
 *     offset (its cut edge snaps to the screen edge only when needed);
 *     windows wider than the viewport are left-aligned.
 *   - VIRTUAL POSITIONS FROM SIZES: every other window's position is derived
 *     purely from the widths (cumulative strip positions, panned by the
 *     anchor offset). Oversized windows keep their width — no proportional
 *     rescaling.
 *   - CLAMP-AWARE REALIZATION: Muffin clamps every programmatic geometry
 *     change to the X screen bounds (frame_x <= screen_right - frame_w), so
 *     a virtual position that would protrude lands clamped at the screen
 *     edge — on top of the focused window when raised (the overlap bug).
 *     Therefore the caller is told exactly what to lower:
 *       - `offscreenKeys`: off-view windows. Parking sides (inner edges /
 *         unknown): pinned on the edge visible window. Overflow sides: kept
 *         at their TRUE strip position (the WM clamps it to the screen edge).
 *       - `crossingKeys`: IN-VIEW windows whose rect reaches past the work
 *         area — protruding past the screen edge or onto the neighboring
 *         monitor. The focused window is never in this list. The caller
 *         lowers them to the VERY BOTTOM so they can never mask windows on
 *         the other monitor (e.g. a YouTube window).
 *   - CLICKABLE PEEK via anchor slack (`peekPx` > 0): when the focused
 *     window is snapped to an overflow-side edge and a neighbour sits
 *     off-view there, the anchor keeps `peekPx` of slack between its cut
 *     edge and the screen edge, so the (clamped, lowered) neighbour shows a
 *     clickable sliver in that slack. Parking sides never slack (the sliver
 *     would sit over the neighbor monitor).
 *   - OVERLAP-FREE FOCUS (v0.693): Muffin clamps a neighbour whose rect was
 *     cut on a PARKING side back onto the work-area edge while keeping its
 *     width, so its realized rect slides into the focused window and the
 *     focus masks it. Only the focused window is therefore pushed clear of
 *     those realized rects; a push that leaves the monitor makes it yield
 *     width (>= minW), and a push with no feasible spot is reverted. Parked
 *     stack-under pairs, crossing windows and the peek-slack neighbour are
 *     intentional overlaps and stay untouched.
 *   - FOCUS HOLD / ZERO-MOTION ACTIVATE (v0.694): the anchor pan above only
 *     looks at VIRTUAL slots, so activating a window whose virtual slot is
 *     cut on the overflow side re-pans the strip even though Muffin already
 *     clamps that window flush at the overflow edge, fully on-screen (it just
 *     sits lowered behind its neighbour). Activating it should then cost ZERO
 *     motion — only the raise — which is the minimum transition. Therefore:
 *     if the focused window's virtual slot at the PREVIOUS offset still
 *     intersects the viewport, is not cut on a parking side, and fits the
 *     monitor width, hold that offset (peek slack and the focus push are
 *     skipped). The (minor) overlap with the lowered neighbour stays by
 *     design; windows never move just because focus moved onto them.
 *   - REALIZED-RECT GATE (v0.695): the hold is only for windows already
 *     realized (nearly) fully on this monitor. The caller passes the focused
 *     window's live frame rect as `focusRealized` ({x, width}); if it protrudes
 *     far past a monitor edge the window is parked off-view with just a peek
 *     sliver, and activating it must PAN it into view — holding there would
 *     freeze it off-screen. Missing rect => no hold (pan is the safe minimum).
 *   - NEIGHBOUR-MASK GATE (v0.696): the hold also declines when raising the
 *     focus would COMPLETELY cover an in-view neighbour (the focus's clamped
 *     rect fully spans the neighbour's virtual slot): the frozen "behind"
 *     state would leave that neighbour masked. The anchor pan + pass-4 push
 *     then rearrange: neighbour flush-left on top of the parked window,
 *     focus pushed clear and fully visible. Partial overlap still holds.
 *   - PUSH-ON-RESIZE (v0.704, `pushKey`): the window the user is resizing keeps
 *     the position the grab left it at, and every other window is placed
 *     end-to-end in strip order around it, so the width it gains pushes the
 *     neighbours away from it (earlier windows left, later windows right) until
 *     they leave the screen. Resizing must not re-anchor the strip on a screen
 *     edge — that is the activation snap's job — and in push mode the park-on-edge
 *     copy stands down, because a window pushed off-screen must stay pushed. This
 *     is what the user described: brave (last) expanding pushes terminal and nemo
 *     to the left; terminal (middle) expanding toward the right pushes brave right
 *     by exactly what terminal gained. Applying the snap instead while the grab was
 *     live was the position-swap bug: the grabbed window cannot move, so the
 *     neighbours landed around a position it could never reach.
 *   - GUARANTEED OVERFLOW SLICE (v0.697): the rightmost cut slot keeps at
 *     least `minSlicePx` of its width visible; thinner slack makes the
 *     preceding columns yield width proportionally (never below minW), so an
 *     overflow window never vanishes completely behind its neighbours.
 *   - SLICE GATE (v0.697): a second way to earn the focus hold — an overflow
 *     window whose virtual slot still shows >= 25% of its width (the
 *     deliberate "cut at the screen edge" state, e.g. the half-visible last
 *     column) holds the previous offset on activation: every column stays
 *     side by side and only the raise happens. A thinner peek sliver still
 *     pans into view (v0.695); a fully off-view slot always pans.
 *   - FOCUS SNAP (v0.698, `mode: 'snap'`) — the user's activation rule, used
 *     when the focused window is already part of the strip:
 *       - focus fully realized on the monitor => the CALLER holds (zero
 *         motion) and never reaches this mode;
 *       - otherwise the focus is snapped flush to the work-area edge on the
 *         side it came from (`snapSide`: 'left' | 'right', decided by the
 *         realized rect's center vs the monitor center) keeping its REALIZED
 *         width, and every other window is placed adjacently in strip order,
 *         extending away from the snapped edge. Widths come from realized
 *         rects FIRST (what is on screen keeps the size it was arranged
 *         with), then width overrides, then an even share.
 *         Hold, peek slack, the slice yield and the pass-4 push all stand
 *         down: the snapped edge is the promise. Windows that no longer fit
 *         are cut / parked / lowered exactly as in overflow mode, so a
 *         protruding window still goes behind the other monitor's windows.
 *   - CROPPED-ACTIVATION SLIVER (v0.708, `snapPeekPx`): the activation snap
 *     must not hide the neighbour on the cropped side. When that neighbour
 *     exists and the focus has room to inland, the anchor moves `snapPeekPx`
 *     away from the snapped edge, so the neighbour becomes a crossing window
 *     (caller: minimize + ghost) and keeps a thin clickable ghost sliver at
 *     the work-area edge; the focus stays fully visible. With no neighbour on
 *     the cropped side, no room, or `snapPeekPx` 0, the v0.698 flush snap is
 *     the fallback (an inland shift with no neighbour would open a wallpaper
 *     band instead of a sliver).
 *   - REVEAL EDGE SHRINK (v0.703, `computeRevealEdgeShrink`, hotkey): the fill
 *     stays as it is; when the in-view windows reach the overflow edge, Muffin's
 *     mandatory on-screen band for the off-view window (clamp(width/4, 10, 75))
 *     lands on top of them, so its sliver is covered. On request, the function
 *     reports the smallest SHRINK of the in-view windows that leaves
 *     `band + inner gap` free at the edge — never a grow, never below the tile
 *     minimum, and only within `maxShrinkPx`; a bigger change is reported without
 *     being applied. Shrinking can only open space at the far edge, so a window
 *     lying before the first in-view window (a left-side reveal) is not shrinkable.
 *   - HOLD ANCHOR (v0.703, `holdAnchor`): the retile that applies a reveal keeps the
 *     pan it has — the offset is the previous one and the peek slack, the slice yield
 *     and the focus push stand down, so the band region the shrink opened stays at the
 *     overflow edge instead of being re-covered by the re-panned columns.
 */

// Cinnamon's module loader resolves EVERY relative require against the
// extension root (the parent's dir propagates through requireModule), while
// Node resolves them file-relative. From this subfolder the two spellings
// differ, so try the file-relative one first (tests) and fall back to the
// root-relative one (the live extension).
let _wu;
try {
    _wu = require('./window-utils');
} catch (e) {
    _wu = require('./hyprmon/window-utils');
}
const { applyInnerGapsToRect } = _wu;

function _clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
}

// v0.757: GHOST BUDGET. A ghost lane sits flush at a strip end: its own
// `laneW` plus ONE seam share (gapHalf) — the survivor's own gap inset
// supplies the other half, so the ghost-to-window seam is a full innerGap.
// Each ghost side therefore consumes `laneW + gapHalf` px of the width
// budget. The default column widths subtract the reservation for the ghost
// sides the strip predicts, so the default strip (2 visible columns + a
// ghost at each end) tiles the work area EXACTLY: 18 + 18 + 897 + 18 + 897
// + 18 + 18 = 1884 on the 1920px monitor. Pinned / override / realized
// widths are never shrunk — when a remembered width leaves no room the lane
// clamps toward the edge or laneOK drops it (the user's choice).
function ghostSideReservePx(sides, laneW, gapHalf) {
    return Math.max(0, sides) * Math.max(0, Math.floor(laneW) + Math.floor(gapHalf));
}

// v0.697: minimum fraction of the focused window's width that must stay
// visible in its virtual slot for the SLICE GATE to earn a focus hold.
const HOLD_SLICE_MIN_FRAC = 0.25;

// v0.703: Muffin's minimum on-screen band (src/core/constraints.c,
// constrain_partially_onscreen, the highest-priority constraint): every move
// must keep clamp(width/4, 10, 75) px of the window inside the on-screen
// region, so a normal window can NEVER be placed fully off the screen. An
// off-view strip window is therefore pulled back to the work-area edge by at
// least this much, and its sliver is only visible when the in-view windows
// leave that region free.
function minOnscreenBandPx(width) {
    const w = Math.floor(Number(width) || 0);
    if (w <= 0) return 0;
    return _clamp(Math.floor(w / 4), 10, 75);
}

// v0.745: PARK COLLAPSE — A GAP IS NEVER ALLOWED IN THE STRIP (shared by
// computeScrollLayout pass 5).
// A slot the caller is about to minimize (parked off-view, or crossing
// without a live hang) keeps its parked FRAME, but its CELL must not stay
// in the width budget: the cell interior would sit there as a wallpaper
// band nobody can use and no window would ever fill (observed 2026-12-18:
// activating Nemo parked Brave and left a 465px hole right of the OC
// window — "the gap is never allowed in scrolling tile"). Collapsing the
// cell to ZERO width packs the survivors contiguous (one innerGap seam
// between them) and leaves each parked window a thin ghost LANE flush at
// the strip end, so the leftover lands BEYOND the strip end instead of
// inside the strip.
//   - the anchor window keeps its exact FRAME x (v0.749: the caller's
//     offset already folds in the gap inset of the anchor's cell); gaps close
//     toward it from both sides (a parked cell after the anchor moves nothing);
//   - survivor widths are kept exactly (the no-stretch rule);
//   - a lane is CLAMPED into the strip's monitor band (v0.746): one that
//     would dangle past the edge keeps its on-band part; only a lane with
//     no on-band remnant, or that touches a survivor rect, is dropped —
//     then the caller keeps its own edge sliver, so a parked window never
//     loses its click target;
//   - when the repacked survivors would NOT all stay in the work area the
//     collapse declines (ok:false) and the caller retries on the next plan.
// Returns { ok, rects, offset, lanes, collapsed }.
function packCollapseParked(o) {
    const keys = o.keys, wa = o.workArea, widths = o.widths, n = keys.length;
    const innerGap = o.innerGap, laneW = o.laneW;
    const gapHalfA = Math.floor(innerGap / 2), gapHalfB = Math.ceil(innerGap / 2);
    const mon = o.mon; // { l, r } physical monitor bounds (lane containment)
    const parkSet = o.parkSet;
    const ok = (v) => ({ ok: false, rects: null, offset: 0, lanes: null, collapsed: null, reason: v });

    let anchorIdx = Number.isFinite(o.anchorIdx) ? o.anchorIdx : -1;
    if (anchorIdx < 0 || anchorIdx >= n || parkSet.has(String(keys[anchorIdx]))) {
        anchorIdx = -1;
        for (let j = 0; j < n; j++) if (!parkSet.has(String(keys[j]))) { anchorIdx = j; break; }
    }
    if (anchorIdx < 0) return ok('no-survivor');

    const cellW = new Array(n);
    let pBefore = 0; // collapsed width strictly left of the anchor
    for (let j = 0; j < n; j++) {
        cellW[j] = parkSet.has(String(keys[j])) ? 0 : Math.max(0, Math.floor(widths[j]));
        if (j < anchorIdx) pBefore += Math.max(0, Math.floor(widths[j])) - cellW[j];
    }
    // offsetParksHandled: the caller's offset was already solved over the
    // PARK-ZEROED widths (reposition's pack), so the anchor keeps its exact
    // x with no extra compensation. The scroll planner pans over the FULL
    // strip (parks counted), so collapsing cells left of the anchor must
    // shift the block to keep the anchor still: off -= pBefore.
    if (o.offsetParksHandled) pBefore = 0;
    const cum = new Array(n + 1);
    cum[0] = 0;
    for (let j = 0; j < n; j++) cum[j + 1] = cum[j] + cellW[j];
    let off = (Number.isFinite(o.offset) ? o.offset : 0) - pBefore; // the anchor keeps its exact x
    const survJ = [];
    for (let j = 0; j < n; j++) if (!parkSet.has(String(keys[j]))) survJ.push(j);
    // FEASIBLE SLIDE: when the anchored pack would spill either view edge the
    // whole block slides to the nearest feasible band (the survivor sum fits
    // the view once violators are parked; the scroll planner's survivors fit
    // it by construction). LIVE-HANG survivors (crossOkKeys) legitimately
    // protrude past an edge — they impose no bound; only fully-committed
    // survivors do. The anchor keeps its fav x whenever the fav-anchored
    // pack was feasible at all.
    const crossOkFor = o.crossOkKeys || null;
    let loOff = -Infinity, hiOff = Infinity;
    for (const j of survJ) {
        if (crossOkFor && crossOkFor.has(String(keys[j]))) continue;
        loOff = Math.max(loOff, cum[j + 1] - Math.floor(wa.width)); // right edge <= view right
        hiOff = Math.min(hiOff, cum[j]);                           // left edge >= view left
    }
    if (isFinite(loOff) && isFinite(hiOff) && loOff <= hiOff) off = Math.max(loOff, Math.min(hiOff, off));
    const rects = Object.create(null);
    const survIdx = [];
    // v0.749: EVERY survivor cell is gap-inset. The caller's widths are CELL
    // widths that already carry each window's seam share (reposition's
    // pinCellWidth mirrors keptCellWidth for remembered frames), so frames
    // render at their remembered widths exactly AND every adjacent pair gets
    // a full innerGap seam. (The old noPadKeys exemption emitted pin cells
    // RAW — pin↔pin pairs sat flush: the live "the gap between windows are
    // gone", 2026-12-18.)
    for (let j = 0; j < n; j++) {
        const kS = String(keys[j]);
        if (parkSet.has(kS)) continue;
        survIdx.push(j);
        const raw = { x: wa.x + (cum[j] - off), y: wa.y, width: cellW[j], height: wa.height };
        rects[kS] = applyInnerGapsToRect(raw, wa, innerGap);
    }
    // LIVE-HANG survivors may legitimately cross the work-area edge — the
    // caller lists them in crossOkKeys (mirrors its own hang predicate);
    // every other survivor must land fully in view or the collapse declines.
    const crossOk = o.crossOkKeys || null;
    for (const kS in rects) {
        if (crossOk && crossOk.has(kS)) continue;
        if (!rectFullyInWorkArea(rects[kS], wa, 1)) return ok('survivor-out-of-view');
    }
    const lanes = Object.create(null);
    // v0.746 LANE CLAMP: when the anchor is pinned near a view edge the
    // lane for a parked window can dangle past the monitor/work-area edge.
    // Clamp the lane INTO the band instead of rejecting it — the marker
    // stays visible and clickable on the on-band part of its true spot
    // (a 72px lane with only 50px on the monitor still marks the spot).
    // A lane that is fully off the band clamps to zero width and laneOK
    // rejects it as before (the "no room at the strip end" case stands).
    const clampLane = (lane) => {
        if (!lane) return lane;
        const l = mon ? mon.l : wa.x;
        const r = mon ? mon.r : wa.x + wa.width;
        const x0 = Math.max(lane.x, l);
        const x1 = Math.min(lane.x + lane.width, r);
        if (x1 - x0 >= lane.width) return lane; // nothing dangles
        return { x: x0, y: lane.y, width: Math.max(0, x1 - x0), height: lane.height };
    };
    // v0.750: lanes are NOT gap-inset — the engine's contract says the lane
    // rect is monitor-contained and GAP-FREE by planner construction, and the
    // fold (72 -> 54/63 with innerGap 18) silently broke the ghostSliverPx
    // promise. v0.757: the lane now carries its own seam offset — it sits
    // `gapHalf` AWAY from the survivor cell (toward the strip end), so the
    // gap between the lane's edge and the neighbour's (already inset) frame
    // is a FULL innerGap, like every other strip seam. Later parked windows
    // on the same side stack outward lane-flush (the width budget reserves
    // one lane per side; further lanes clamp toward the edge or drop).
    const laneAt = (cellStart) => clampLane(
        { x: wa.x + (cellStart - off), y: wa.y, width: laneW, height: wa.height });
    const laneOK = (lane) => {
        if (!lane || !(lane.width >= 8)) return false;
        if (mon) {
            if (lane.x < mon.l || lane.x + lane.width > mon.r) return false; // never dangles off-monitor
        } else if (lane.x < wa.x - 1 || lane.x + lane.width > wa.x + wa.width + 1) {
            return false; // no mirror: stay inside the band — the engine's edge-sliver fallback covers the rest
        }
        for (const kS in rects) {
            const r = rects[kS];
            if (lane.x < r.x + r.width && r.x < lane.x + lane.width) return false;
        }
        return true;
    };
    const sides = o.sides || Object.create(null);
    const rightParked = [], leftParked = [];
    for (let j = 0; j < n; j++) {
        const kS = String(keys[j]);
        if (!parkSet.has(kS)) continue;
        const pr = (o.rects && o.rects[kS]) || null;
        const side = sides[kS]
            || ((pr && pr.x + pr.width / 2 > wa.x + wa.width / 2) ? 'right' : 'left');
        if (side === 'left') leftParked.push(j); else rightParked.push(j);
    }
    // Strip order preserved: the first right-parked window gets the
    // innermost lane (v0.757: inset by gapHalf so the lane-to-frame seam is
    // a full innerGap), later ones stack outward. Left-side lanes mirror.
    const firstS = survIdx[0], lastS = survIdx[survIdx.length - 1];
    let cell = cum[lastS + 1] + gapHalfA;
    for (const j of rightParked) {
        const lane = laneAt(cell);
        if (laneOK(lane)) lanes[String(keys[j])] = lane;
        cell += laneW;
    }
    cell = cum[firstS] - gapHalfB;
    for (let i = leftParked.length - 1; i >= 0; i--) {
        cell -= laneW;
        const lane = laneAt(cell);
        if (laneOK(lane)) lanes[String(keys[leftParked[i]])] = lane;
    }
    return { ok: true, rects, offset: off, lanes, collapsed: Array.from(parkSet) };
}

// Canonical scrolling-band contract. This is deliberately separate from the
// legacy overflow solver: the legacy solver reserves ghost space from an
// index-based prediction, then changes widths again for minSlice/park collapse.
// The band solver instead solves the budget and the final pan together, and
// derives slivers from the resulting virtual intersections.
function computeBandContractLayout(o) {
    const keys = Array.isArray(o.winKeys) ? o.winKeys : [];
    const n = keys.length;
    const wa = o.workArea;
    const out = {
        rectByKey: Object.create(null), keysInOrder: [], offset: 0,
        offscreenKeys: [], crossingKeys: [],
        parkSideByKey: Object.create(null),
        ghostLaneByKey: Object.create(null), collapsedKeys: [],
        ghostSideByKey: Object.create(null),
    };
    if (!n || !wa) {
        out.bandContract = true;
        return out;
    }

    const colsRaw = Math.floor(Number(o.columns) || 2);
    const cols = Math.max(1, Math.min(8, colsRaw));
    const visible = Math.min(cols, n);
    const minW = Math.max(40, Math.floor(Number(o.minWidth) || 40));
    const innerGap = Math.max(0, Math.floor(Number(o.innerGap) || 0));
    const gapHalfA = Math.floor(innerGap / 2);
    const gapHalfB = Math.ceil(innerGap / 2);
    const ghostW = Math.max(8, Math.min(Math.floor(wa.width), Math.floor(Number(o.ghostSliverPx) || 18)));
    const waR = wa.x + wa.width;
    const overrides = (o.widthOverrides && typeof o.widthOverrides === 'object') ? o.widthOverrides : null;
    const soft = new Set();
    if (Array.isArray(o.softWidthKeys)) {
        for (const k of o.softWidthKeys) if (k !== null && k !== undefined && k !== '') soft.add(String(k));
    }
    const overrideWidth = (j) => {
        const w = Math.floor(Number(overrides ? overrides[String(keys[j])] : 0));
        return Number.isFinite(w) && w > 0 ? Math.max(minW, w) : 0;
    };
    const rawFi = o.focusIndex;
    const fi = (rawFi === null || rawFi === undefined || rawFi === '') ? NaN : Math.floor(Number(rawFi));
    const focusFits = Number.isFinite(fi) && fi >= 0 && fi < n;
    const prevOff = Math.floor(Number(o.prevOffset) || 0);
    const maxOffIdx = Math.max(0, n - visible);
    const allowGhosts = n > visible;

    // v0.770 CANONICAL PAN-INDEPENDENT BUDGET. The auto share is a property of
    // the whole strip, not of whichever page the current pan happens to show.
    // The old per-page share let the reference page flip with prevOffset: a
    // page whose visible run carried a bigger pin (Disks 976) produced a
    // smaller auto share than a page with a smaller pin (Downloads 820), so
    // cycling focus resized the auto windows back and forth (engine.log
    // 12-22 16:30 mon1: 882 <-> 1038). Compute the LARGEST share that fits
    // EVERY candidate page instead — the min across pages. A page whose pins
    // alone overflow the band cannot constrain the share (explicit pins may
    // overflow, see the pin tests). The rounding remainder is canonicalized
    // the same way so the leftover pixel never lands on a page-dependent slot.
    let canonicalBase = null;
    let canonicalRemainder = 0;
    {
        const reserve = allowGhosts ? ghostSideReservePx(2, ghostW, gapHalfA) : 0;
        for (let s = 0; s <= maxOffIdx; s++) {
            const end = Math.min(n, s + visible);
            let fixedVisible = 0;
            let unfixedVisible = 0;
            for (let j = s; j < end; j++) {
                const k = String(keys[j]);
                if (!soft.has(k) && overrideWidth(j)) fixedVisible += overrideWidth(j);
                else unfixedVisible++;
            }
            if (unfixedVisible === 0) continue;
            const available = wa.width - fixedVisible - reserve;
            if (available < unfixedVisible * minW) continue;
            const base = Math.floor(available / unfixedVisible);
            if (canonicalBase === null || base < canonicalBase) {
                canonicalBase = base;
                canonicalRemainder = available - base * unfixedVisible;
            }
        }
        if (canonicalBase === null) canonicalBase = minW;
    }
    const canonicalWidths = new Array(n);
    for (let j = 0; j < n; j++) {
        const k = String(keys[j]);
        canonicalWidths[j] = soft.has(k) ? canonicalBase : (overrideWidth(j) || canonicalBase);
    }
    if (canonicalRemainder > 0) {
        // Distribute the leftover pixels across ALL non-pinned slots — soft
        // stamps AND plain autos (the old per-page pass rounded the whole
        // unfixed set) — MIDDLE-OUT: the same order the old 'middle' rounding
        // mode used and the tie-break winner of candidate selection (order 0).
        // Center slots absorb the slack; the strip-edge slots keep the base
        // share that the sliver contract's crossing geometry is measured
        // against. One fixed rule for every candidate: the remainder can
        // never move with the pan. A page whose pins leave slack beyond its
        // own remainder may absorb the extra pixel into the ghost
        // reservation; the reservation is a hypothesis, not a prediction.
        const unfixed = [];
        for (let j = 0; j < n; j++) {
            const k = String(keys[j]);
            if (soft.has(k) || !overrideWidth(j)) unfixed.push(j);
        }
        unfixed.sort((a, b) => {
            const da = Math.abs(a - (n - 1) / 2);
            const db = Math.abs(b - (n - 1) / 2);
            return da - db || a - b;
        });
        for (let i = 0; i < unfixed.length && i < canonicalRemainder; i++) {
            canonicalWidths[unfixed[i]] += 1;
        }
    }

    // Build complete candidate plans. `reserveSides` is a budget hypothesis,
    // never a prediction of the visible ghosts: the returned sides always come
    // from the final virtual intersections. v0.768 STABLE BUDGET: every
    // overflowing plan shares the single two-side hypothesis (counts=[2]
    // below), so selection no longer requires the intersections to consume
    // exactly the reservation — at a strip end the one crossing side widens
    // its lane to 2xghostW, whose footprint equals the two-side reservation.
    // There is no second minSlice shrink pass. Offset modes let a consistent
    // existing pan win; explicit boundaries are only a fallback for a
    // degenerate pan.
    const makePlan = (reserveSides, order, roundingMode, offsetMode, startIndex) => {
        // v0.770: every candidate carries the SAME canonical pan-independent
        // width budget (computed once above from the whole strip). The
        // per-page share and its rounding used to live here; they are exactly
        // what let the pan x-coordinate resize a window — the reference page's
        // pin composition flipped the share with prevOffset. startIndex still
        // anchors the candidate's page hypothesis for selection, but it can no
        // longer change a width.
        const widths = canonicalWidths.slice();

        const cum = new Array(n + 1).fill(0);
        for (let j = 0; j < n; j++) cum[j + 1] = cum[j] + widths[j];
        const total = cum[n];
        const maxOffset = Math.max(0, total - wa.width);
        let offset;
        if (offsetMode === 'left') {
            offset = 0;
        } else if (offsetMode === 'right') {
            offset = maxOffset;
        } else if (offsetMode === 'requested') {
            offset = _clamp(prevOff, 0, maxOffset);
        } else if (focusFits && widths[fi] <= wa.width) {
            const lo = cum[fi + 1] - wa.width;
            const hi = cum[fi];
            let off = _clamp(prevOff, lo, hi);
            // v0.767: a clamped landing sits EXACTLY flush and the strip
            // neighbour on that side only TOUCHES the work-area edge —
            // touching is not crossing (:505), so no ghost lane appears and
            // the middle pan loses its edge sliver (engine.log 12-22 11:18:
            // the jump-to-Nemo clamped flush at cum[focus] and Disks ended
            // exactly at the left edge, ghost-less, while the band contract
            // promises a middle pan shows its edge slivers). Inset by one
            // ghost-side reservation (ghostW + gapHalf, the same term as
            // ghostSideReservePx) so the neighbour crosses and its lane
            // appears with an exact innerGap seam to the focused frame.
            // Only a TRUE middle pan (flush bound strictly inside
            // 0/maxOffset) with a slot on that side; strip ends keep the
            // opposite-sliver-only contract and interior pans (no clamping)
            // are never moved.
            const inset = ghostW + gapHalfA;
            if (off === hi && hi > 0 && hi < maxOffset && fi > 0 && off - inset >= lo) {
                off = hi - inset;
            } else if (off === lo && lo > 0 && lo < maxOffset && fi < n - 1 && off + inset <= hi) {
                off = lo + inset;
            }
            offset = _clamp(off, 0, maxOffset);
        } else if (focusFits) {
            offset = _clamp(cum[fi], 0, maxOffset);
        } else {
            offset = _clamp(prevOff, 0, maxOffset);
        }

        const cells = new Array(n);
        for (let j = 0; j < n; j++) {
            cells[j] = {
                x: wa.x + cum[j] - offset,
                y: wa.y,
                width: widths[j],
                height: wa.height,
            };
        }
        const crossing = [];
        const offscreen = [];
        const left = [];
        const right = [];
        let firstFullIndex = -1;
        let firstVisibleIndex = -1;
        const focusKey = focusFits ? String(keys[fi]) : null;
        for (let j = 0; j < n; j++) {
            const k = String(keys[j]);
            const r = cells[j];
            const intersects = r.x < waR && r.x + r.width > wa.x
                && r.y < wa.y + wa.height && r.y + r.height > wa.y;
            if (!intersects) {
                offscreen.push(k);
                continue;
            }
            if (firstVisibleIndex < 0) firstVisibleIndex = j;
            const fullyInside = r.x >= wa.x - 1 && r.x + r.width <= waR + 1
                && r.y >= wa.y - 1 && r.y + r.height <= wa.y + wa.height + 1;
            if (fullyInside) {
                if (firstFullIndex < 0) firstFullIndex = j;
                continue;
            }
            crossing.push(k);
            const cutLeft = r.x < wa.x;
            const cutRight = r.x + r.width > waR;
            if (cutLeft && !cutRight) left.push({ key: k, cell: r });
            else if (cutRight && !cutLeft) right.push({ key: k, cell: r });
            else if (cutLeft && cutRight) {
                // An oversized non-focused pin has two cut edges but can have
                // only one marker. Keep the side nearest its center.
                if (r.x + r.width / 2 < wa.x + wa.width / 2) left.push({ key: k, cell: r });
                else right.push({ key: k, cell: r });
            }
        }
        // At most one clickable sliver per band edge. If unusual pinned widths
        // make several cells cross the same edge, mark the nearest one.
        left.sort((a, b) => (b.cell.x + b.cell.width) - (a.cell.x + a.cell.width));
        right.sort((a, b) => a.cell.x - b.cell.x);
        const ghostSide = Object.create(null);
        const ghostLane = Object.create(null);
        const leftMarker = left.find(item => item.key !== focusKey);
        const rightMarker = right.find(item => item.key !== focusKey);
        if (leftMarker) ghostSide[leftMarker.key] = 'left';
        if (rightMarker) ghostSide[rightMarker.key] = 'right';
        // v0.768 STABLE BUDGET lane width: when exactly one band edge carries
        // a sliver (a strip end under the two-side budget) that lane absorbs
        // both reserved lanes. A middle pan keeps two ghostW lanes.
        // v0.771 SEAM-EXACT END LANE: the strip-end lane ends exactly one
        // innerGap before the first full frame on that side. The frames and
        // the lane share the marker's cell edge: applyInnerGapsToRect insets
        // a frame's LEFT edge by floor(gap/2) and its RIGHT edge by ceil(gap/
        // 2), so the first full frame's facing edge sits gapHalfA past the
        // shared cell edge on the left band and gapHalfB short of it on the
        // right. Backing the frame inset out of the straddle puts the lane
        // edge exactly innerGap away — the same seam every window pair gets,
        // for odd AND even gaps (live innerGap 9: the old 2xghostW cap left
        // a 12px void, engine.log 12-22 20:29 mon1 fi=3). The v0.770 budget
        // reserves a FIXED ghostW per side and never consumes the emitted
        // lane width, so widening the drawn lane cannot make window widths
        // pan-dependent. The ghost is CLIPPED to the lane (engine
        // #ghostSliverFor), so anything across the marker's straddle that the
        // lane does not cover is wallpaper — the "void" the v0.771 fix removes.
        // A seam-exact lane is always NARROWER than the straddle (frameInset <
        // innerGap), so it can never spill past the marker into the neighbour;
        // the band width is therefore a pure safety bound (it only guards
        // pathological inputs), never a truncation of a valid deep cut. The
        // floor keeps the sliver clickable on razor-thin straddles.
        const laneWidthBySide = { left: ghostW, right: ghostW };
        // v0.772: seam-exact straddle coverage on EVERY side that carries a
        // marker, including both-marker middle pans. v0.771 widened only the
        // exactly-one-marker (strip-end) case; a middle pan whose straddle
        // exceeds ghostSliverPx fell back to the bare sliver and left wallpaper
        // between the last visible frame and the edge sliver. Reachable in
        // practice once learned widths widen the strip (engine.log 12-22 21:09
        // mon1 fi=1 off=774: OC straddle 114px vs an 18px lane -> ~96px void;
        // the user reads the void as "gap to the right sliver" and expects the
        // edge window to look like a real clipped window). A straddle-covering
        // lane paints the marker's edge content from the lane origin, which is
        // pixel-identical to a clipped real window. Contiguous cells keep
        // leftStraddle + rightStraddle < wa.width, so widened lanes on both
        // sides cannot collide; the band width stays a pure safety bound and
        // the ghostW floor keeps razor-thin straddles clickable. The lane end
        // still lands exactly one innerGap before the neighbour frame on each
        // side (cell.x - gapHalfB + innerGap vs frame right cell.x - gapHalfB).
        for (const side of ['left', 'right']) {
            const marker = side === 'left' ? leftMarker : rightMarker;
            if (!marker) continue;
            const straddle = side === 'left'
                ? (marker.cell.x + marker.cell.width) - wa.x
                : waR - marker.cell.x;
            const frameInset = side === 'left' ? gapHalfA : gapHalfB;
            laneWidthBySide[side] = _clamp(straddle + frameInset - innerGap, ghostW, wa.width);
        }
        for (const k of Object.keys(ghostSide)) {
            const side = ghostSide[k];
            ghostLane[k] = {
                x: side === 'left' ? wa.x : waR - laneWidthBySide[side],
                y: wa.y,
                width: laneWidthBySide[side],
                height: wa.height,
            };
        }
        // Budget analysis must not depend on which window has focus.  Keep
        // the geometric sides even when the focused slot is crossing; final
        // ghost assignment below still excludes that slot from minimization.
        const geometryGhostSides = [];
        if (left.length) geometryGhostSides.push('left');
        if (right.length) geometryGhostSides.push('right');
        geometryGhostSides.sort();
        const actualSides = geometryGhostSides.length;
        // Score exact lane-to-frame seams without using them to move the pan.
        // This distinguishes an aligned two-sliver plan from an arbitrary pan
        // with the same ghost topology, while leaving pinned overflow usable.
        // Seam geometry follows the emitted lane width, so the widened
        // strip-end lane is scored as the engine will actually paint it.
        const frameRects = cells.map(cell => applyInnerGapsToRect(cell, wa, innerGap));
        const seamScoreBySide = { left: 0, right: 0 };
        for (const side of ['left', 'right']) {
            const laneW = laneWidthBySide[side];
            const lane = side === 'left'
                ? { x: wa.x, width: laneW }
                : { x: waR - laneW, width: laneW };
            let seam = null;
            if (side === 'left') {
                let nearest = null;
                for (const r of frameRects) {
                    if (r.x >= lane.x + lane.width - 1
                        && (nearest === null || r.x < nearest.x)) nearest = r;
                }
                if (nearest) seam = nearest.x - (lane.x + lane.width);
            } else {
                let nearest = null;
                for (const r of frameRects) {
                    if (r.x + r.width <= lane.x + 1
                        && (nearest === null || r.x + r.width > nearest.x + nearest.width)) nearest = r;
                }
                if (nearest) seam = lane.x - (nearest.x + nearest.width);
            }
            if (seam === innerGap) seamScoreBySide[side] = 1;
        }
        const focusCell = focusFits ? cells[fi] : null;
        const focusOK = !focusCell || widths[fi] > wa.width
            || (focusCell.x >= wa.x - 1 && focusCell.x + focusCell.width <= waR + 1);
        const visiblePinned = cells.some((r, j) => {
            const k = String(keys[j]);
            return !soft.has(k) && overrideWidth(j) && r.x < waR && r.x + r.width > wa.x;
        });
        // A budget is for a page of columns, not for whichever window happens
        // to have focus.  Only accept the hypothesis whose page starts at the
        // first fully visible slot (or at the first intersecting slot when no
        // slot is fully visible).  Without this alignment, a later page can
        // win at offset 0 and make the same final pan depend on focus.
        const budgetAnchor = firstFullIndex >= 0 ? firstFullIndex : firstVisibleIndex;
        const expectedStartIndex = _clamp(budgetAnchor < 0 ? 0 : budgetAnchor, 0, maxOffIdx);
        const candidate = {
            order, startIndex, expectedStartIndex, reserveSides, widths, offset, maxOffset, actualSides, geometryGhostSides, focusOK, visiblePinned,
            cells, crossing, offscreen, ghostSide, ghostLane,
            offsetMode, seamScoreBySide,
            seamScore: seamScoreBySide.left + seamScoreBySide.right,
        };
        return candidate;
    };

    // v0.768 STABLE BUDGET: when the strip overflows, every candidate shares
    // the single two-side reserve hypothesis, so window widths are identical
    // at every pan — the pan x-coordinate can never resize a window. A strip
    // end simply realizes one crossing side and widens that lane to 2xghostW
    // (lane emission below), whose footprint equals the two-side reservation.
    // Rounding and offset remain candidate inputs, not post-pass corrections;
    // boundary candidates are fallbacks, never a different width budget.
    const counts = allowGhosts ? [2] : [0];
    const roundingModes = allowGhosts
        ? ['middle', 'start', 'end', 'visibleStart', 'visibleEnd', 'visibleMiddle']
        : ['start'];
    const offsetModes = ['anchor', 'requested', 'left', 'right'];
    const plans = [];
    for (let startIndex = 0; startIndex <= maxOffIdx; startIndex++) {
        for (const c of counts) {
            for (let order = 0; order < roundingModes.length; order++) {
                for (const offsetMode of offsetModes) {
                    plans.push(makePlan(c, order, roundingModes[order], offsetMode, startIndex));
                }
            }
        }
    }
    const alignedPlans = plans.filter(p => p.startIndex === p.expectedStartIndex);
    const endOK = (p) => {
        if (!allowGhosts || p.maxOffset <= 0) return true;
        if (p.offset === 0) return p.geometryGhostSides.includes('right');
        if (p.offset === p.maxOffset) return p.geometryGhostSides.includes('left');
        return true;
    };
    const boundarySide = (p) => {
        if (p.offset === 0) return 'left';
        if (p.offset === p.maxOffset) return 'right';
        return null;
    };
    const comparePlans = (a, b) => {
        // At the same strip end, an exact opposite-lane seam outranks a
        // one-pixel difference in where that end was clamped. Elsewhere the
        // requested pan wins first; seam scoring only breaks equal-pan ties.
        const aEnd = boundarySide(a), bEnd = boundarySide(b);
        if (aEnd && aEnd === bEnd) {
            const needed = aEnd === 'left' ? 'right' : 'left';
            const aOK = a.seamScoreBySide[needed] === 1;
            const bOK = b.seamScoreBySide[needed] === 1;
            if (aOK !== bOK) return aOK ? -1 : 1;
        }
        const ap = Math.abs(a.offset - prevOff);
        const bp = Math.abs(b.offset - prevOff);
        if (ap !== bp) return ap - bp;
        if (a.seamScore !== b.seamScore) return b.seamScore - a.seamScore;
        if (a.actualSides !== b.actualSides) return b.actualSides - a.actualSides;
        if (a.order !== b.order) return a.order - b.order;
        return a.startIndex - b.startIndex;
    };
    const budgetConsistent = alignedPlans.filter(p => endOK(p));
    let referencePool = budgetConsistent.filter(p => p.offsetMode === 'requested');
    if (!referencePool.length) referencePool = budgetConsistent.filter(p => p.offsetMode === 'left' || p.offsetMode === 'right');
    if (!referencePool.length) referencePool = budgetConsistent;
    referencePool.sort(comparePlans);
    const reference = referencePool[0] || null;
    let pool = [];
    if (reference) {
        // Select the width budget at the requested pan without consulting
        // focus.  Focus may change the pan afterwards, but must not silently
        // choose a different set of widths for that same pan.
        // The reference pan establishes the page and reserve budget.  Rounding
        // remains a candidate input: at a strip end the exact seam variant can
        // win without changing the underlying budget or snapping the pan.
        // Once that budget is fixed, focus panning may move to a different
        // visible page; requiring the old page alignment again would make
        // focus reveal impossible.
        // Freeze the reference's complete width budget, including its
        // deterministic rounding distribution.  Otherwise a focusOK filter can
        // select a different rounding mode (and therefore different widths)
        // even though the requested pan and reserve hypothesis are identical.
        // Focus is allowed to choose another offset mode for this one budget;
        // it must not re-solve widths or the geometric edge-lane hypothesis.
        const budgetPlans = plans.filter(p => p.startIndex === reference.startIndex
            && p.reserveSides === reference.reserveSides && p.order === reference.order);
        const focusConsistent = budgetPlans.filter(p => p.focusOK && endOK(p));
        const focusPan = focusConsistent.filter(p => p.offsetMode === 'anchor' || p.offsetMode === 'requested');
        pool = focusPan.length ? focusPan : focusConsistent;
        if (!pool.length) pool = budgetPlans.filter(p => p.focusOK && endOK(p));
        if (!pool.length) pool = budgetPlans.filter(p => p.focusOK);
        if (!pool.length) pool = budgetPlans.slice();
    } else {
        const consistent = alignedPlans.filter(p => p.focusOK && endOK(p));
        const panPlans = consistent.filter(p => p.offsetMode === 'anchor' || p.offsetMode === 'requested');
        pool = panPlans.length ? panPlans : consistent;
        if (!pool.length) pool = alignedPlans.filter(p => p.focusOK && endOK(p));
        if (!pool.length) pool = alignedPlans.filter(p => p.focusOK);
        if (!pool.length) pool = alignedPlans.slice();
        if (!pool.length) pool = plans.filter(p => p.focusOK);
        if (!pool.length) pool = plans.slice();
    }
    if (allowGhosts) {
        const withGhosts = pool.filter(p => p.actualSides > 0);
        if (withGhosts.length) pool = withGhosts;
    }
    pool.sort(comparePlans);
    const chosen = pool[0];
    out.bandContract = true;
    out.offset = chosen.offset;
    out.bandWidths = chosen.widths.slice();
    out.bandReserveSides = chosen.reserveSides;
    out.bandGhostSides = [];
    out.bandCellRectByKey = Object.create(null);
    for (let j = 0; j < n; j++) {
        const k = String(keys[j]);
        out.keysInOrder.push(k);
        out.bandCellRectByKey[k] = chosen.cells[j];
        out.rectByKey[k] = applyInnerGapsToRect(chosen.cells[j], wa, innerGap);
    }
    out.crossingKeys = chosen.crossing.slice();
    out.offscreenKeys = chosen.offscreen.slice();
    for (const k of Object.keys(chosen.ghostSide)) {
        const side = chosen.ghostSide[k];
        out.ghostSideByKey[k] = side;
        out.parkSideByKey[k] = side;
        out.ghostLaneByKey[k] = chosen.ghostLane[k];
        out.bandGhostSides.push(side);
    }
    out.bandGhostSides.sort();
    out.bandSignature = JSON.stringify({
        offset: chosen.offset,
        widths: chosen.widths,
        ghosts: Object.keys(chosen.ghostSide).sort().map(k => [k, chosen.ghostSide[k]]),
    });
    return out;
}

function computeScrollLayout(opts) {
    const o = (opts && typeof opts === 'object') ? opts : Object.create(null);
    const keys = Array.isArray(o.winKeys) ? o.winKeys : [];
    const n = keys.length;
    const wa = o.workArea;

    const out = {
        rectByKey: Object.create(null), keysInOrder: [], offset: 0,
        offscreenKeys: [], crossingKeys: [],
        parkSideByKey: Object.create(null),
        // v0.745: PARK COLLAPSE outputs — see pass 5.
        ghostLaneByKey: Object.create(null), collapsedKeys: [],
    };
    if (!n || !wa) return out;
    if (o.bandContract) return computeBandContractLayout(o);

    const colsRaw = Math.floor(Number(o.columns) || 2);
    const cols = Math.max(1, Math.min(8, colsRaw));
    const visible = Math.min(cols, n);
    const minW = Math.max(40, Math.floor(Number(o.minWidth) || 40));
    const mode = (o.mode === 'overflow' || o.mode === 'snap') ? 'overflow' : 'park';
    // v0.698: 'snap' runs the overflow machinery with the focus rule forced:
    // the anchor lands flush on a work-area edge, learned overrides win over
    // realized widths (realized is the fallback), and the hold / peek /
    // slice-yield / push passes stand down.
    const snapMode = (o.mode === 'snap');

    // v0.704: PUSH-ON-RESIZE anchor. The window the user resized keeps the position
    // the grab left it at, and every other window is placed end-to-end in strip order
    // around it — so the width it gains pushes the neighbours away from it: windows
    // earlier in the order go left, windows later in the order go right. Resizing
    // does not re-anchor the strip on a screen edge; that is the activation snap's
    // job. Both behaviours the user described follow from this one rule:
    //   brave (last) expanding pushes terminal and nemo to the left;
    //   terminal (middle) expanding toward the right pushes brave right by exactly
    //   what terminal gained.
    const pushKeyRaw = (o.pushKey === null || o.pushKey === undefined) ? null : String(o.pushKey);
    const pushIdx = pushKeyRaw ? keys.indexOf(pushKeyRaw) : -1;
    const pushMode = pushIdx >= 0;

    // v0.703: HOLD ANCHOR (the reveal retile). The reveal promise is "fill as it
    // is, shrink only": the strip must not re-pan, otherwise the freed band region
    // moves to the opposite side and the sliver is covered again. The offset stays
    // the previous one and the passes that could move or re-rescale widths (peek
    // slack, the slice yield, the focus push) stand down — the plan already
    // guarantees the band region is free.
    const holdAnchor = !!o.holdAnchor;

    // v0.760: UNTRUSTED PREV OFFSET. The caller re-derived the whole strip
    // (reset-layout, the first startup plan) and deleted the remembered pan,
    // so prevOffset is a meaningless 0 — NOT "the focus was realized there".
    // The focus-hold pass would still pin the pan to that ghost offset and
    // strand the focused window as an edge sliver (observed after reset-layout:
    // the hold fired off prevOff=0 while the focus's live frame sat at the OLD
    // pan, fully on-screen, so realizedOnScreen "approved" the wrong offset).
    // Stand the hold down: the anchor pass already clamps prevOff into the
    // focus's feasible range and the peek slack builds on it — the sane reset
    // layout. Normal activations never set the flag; the zero-motion hold is
    // untouched everywhere else.
    const untrustedPrev = !!o.untrustedPrevOffset;

    const overrides = (o.widthOverrides && typeof o.widthOverrides === 'object') ? o.widthOverrides : null;
    const overrideWidth = (j) => {
        const ow = Math.floor(Number(overrides ? overrides[String(keys[j])] : 0));
        if (!Number.isFinite(ow) || ow <= 0) return 0;
        // Park mode clamps an override to the work area (it must fit the
        // visible columns); overflow mode only enforces the minimum so an
        // oversized window really keeps its size and protrudes.
        return (mode === 'overflow')
            ? Math.max(minW, ow)
            : Math.max(minW, Math.min(wa.width, ow));
    };

    // v0.759: SOFT WIDTH PROVENANCE. `softWidthKeys` names the keys whose
    // remembered width is an ENGINE stamp (park stamp, reveal yield) instead
    // of a user choice. In plain overflow and snap modes a soft key counts as
    // UNFIXED in the width budget and receives the computed slotW: the stamp
    // cannot freeze the arrangement, so the budget leftover is absorbed by
    // soft windows instead of landing as edge gaps between the strip and the
    // work-area edge (the unf0=0 fallback redistributes NOTHING — observed:
    // every visible window carrying a stamp left a 45px left + 10px right
    // edge gap on mon0). User pins (override without soft membership) and
    // realized-no-override frames stay FIXED. Push mode and hold-anchor
    // re-tiles stand down entirely: the drag zero-motion promise and the
    // reveal "fill as it is" rule outrank the exact fit.
    const softWidthSet = new Set();
    if (Array.isArray(o.softWidthKeys)) {
        for (const k of o.softWidthKeys) {
            if (k !== null && k !== undefined && k !== '') softWidthSet.add(String(k));
        }
    }
    const isSoftWidth = (j) => !pushMode && !holdAnchor && softWidthSet.has(String(keys[j]));

    const rawFi = o.focusIndex;
    const fi = (rawFi === null || rawFi === undefined || rawFi === '')
        ? NaN
        : Math.floor(Number(rawFi));
    const prevOff = Math.floor(Number(o.prevOffset) || 0);
    const innerGap = Math.max(0, Math.floor(Number(o.innerGap) || 0));
    // v0.745: PARK COLLAPSE inputs. `ghostSliverPx` sizes a collapsed slot's
    // ghost marker lane; `monitors` (all monitor geometries) lets pass 5 mirror
    // the caller's live-hang predicate. Without `monitors` a CROSSING slot is
    // never collapsed (only fully off-view ones), so an unknown topology can
    // never strand a live-hang window.
    // v0.757: default 72 -> 18 — the ghost is a thin edge marker now; the
    // width budget reserves laneW + gapHalf per ghost side so the default
    // strip (2 visible columns + a ghost at each end) tiles the work area
    // exactly. A user setting wins (the budget follows it).
    const ghostSliverPx = Math.max(8, Math.min(400, Math.floor(Number(o.ghostSliverPx) || 18)));
    const monitorList = Array.isArray(o.monitors) ? o.monitors.filter(g => g && Number.isFinite(Number(g.x)) && Number.isFinite(Number(g.width))) : [];

    if (mode === 'park') {
        // ---- classic behavior (v0.689): index-based panning, visible
        // columns fill the work area exactly, off-view windows parked. ----
        const maxOffset = Math.max(0, n - visible);
        let offset;
        if (Number.isFinite(fi) && fi >= 0 && fi < n) {
            offset = _clamp(fi, 0, maxOffset);
        } else {
            offset = _clamp(prevOff, 0, maxOffset);
        }
        out.offset = offset;

        const widths = new Array(n).fill(0);
        const visStart = offset;
        const visEnd = Math.min(n, offset + visible);
        let fixedVis = 0;
        let unfVis = 0;
        for (let j = visStart; j < visEnd; j++) {
            const w = overrideWidth(j);
            if (w) { widths[j] = w; fixedVis += w; } else unfVis++;
        }
        if (unfVis > 0) {
            let avail = wa.width - fixedVis;
            if (fixedVis > 0 && avail < unfVis * minW) {
                // Overrides overflow the visible area: scale them down so the
                // unfixed windows keep at least minW (no squeezed slot that an
                // app with a large WM minimum would clamp and overflow into its
                // neighbour).
                const scale = Math.max(0, wa.width - unfVis * minW) / fixedVis;
                fixedVis = 0;
                for (let j = visStart; j < visEnd; j++) {
                    if (widths[j]) { widths[j] = Math.max(minW, Math.floor(widths[j] * scale)); fixedVis += widths[j]; }
                }
                avail = wa.width - fixedVis;
            }
            const unfW = Math.max(minW, Math.floor(avail / unfVis));
            for (let j = 0; j < n; j++) if (!widths[j]) widths[j] = unfW;
        } else {
            // Every visible window has an override: scale them to fill the area.
            if (fixedVis !== wa.width) {
                const scale = wa.width / fixedVis;
                for (let j = visStart; j < visEnd; j++) widths[j] = Math.max(minW, Math.floor(widths[j] * scale));
            }
            for (let j = 0; j < n; j++) {
                if (!widths[j]) widths[j] = overrideWidth(j) || Math.max(minW, Math.floor(wa.width / visible));
            }
        }

        const cum = new Array(n + 1);
        cum[0] = 0;
        for (let j = 0; j < n; j++) cum[j + 1] = cum[j] + widths[j];

        for (let j = 0; j < n; j++) {
            const k = String(keys[j]);
            const rect = {
                x: wa.x + (cum[j] - cum[offset]),
                y: wa.y,
                width: widths[j],
                height: wa.height,
            };
            out.rectByKey[k] = applyInnerGapsToRect(rect, wa, innerGap);
            out.keysInOrder.push(k);
        }

        // Containment: park off-view windows exactly on the edge visible window
        // (they get lowered by the caller) so nothing ever leaves this monitor.
        // Copy the edge rect wholesale (x, y, width, height) — keeping the
        // parked window's own dimensions would let it peek out around the edge
        // window and look like an overlap.
        if (visible < n) {
            const visEnd2 = offset + visible; // exclusive
            const leftRect = out.rectByKey[String(keys[offset])];
            const rightRect = out.rectByKey[String(keys[visEnd2 - 1])];
            for (let j = 0; j < n; j++) {
                if (j >= offset && j < visEnd2) continue;
                const k = String(keys[j]);
                const onLeft = (j < offset);
                const edge = onLeft ? leftRect : rightRect;
                out.rectByKey[k] = { x: edge.x, y: edge.y, width: edge.width, height: edge.height };
                // v0.743: the parked side — the caller's ghost marks a parked
                // slot with a thin sliver at THIS edge, never the full copy.
                out.parkSideByKey[k] = onLeft ? 'left' : 'right';
                out.offscreenKeys.push(k);
            }
        }

        return out;
    }

    // ---- overflow mode (v0.692): anchor-first, clamp-aware ----

    // Pass 1: SIZES. An index-based offset (focused window, else previous
    // pan) picks the set of windows whose widths we distribute; this keeps
    // the choice stable and independent of the final (width-based) pan.
    const maxOffIdx = Math.max(0, n - visible);
    const off0 = Number.isFinite(fi) && fi >= 0 && fi < n
        ? _clamp(fi, 0, maxOffIdx)
        : _clamp(prevOff, 0, maxOffIdx);

    // v0.698/v0.705: realized widths. A window already on screen keeps the size
    // it was realized with — the zero-motion promise: a manual arrangement is
    // never rescaled behind the user's back. Learned overrides (drag-resized
    // widths) win over the realized frame; the realized frame is the fallback
    // and is UN-PADDED by the inner-gap padding that applyInnerGapsToRect()
    // re-applies below, so repeated retiles never shave a few px off every
    // window (shrink feedback loop). v0.705: honored in PLAIN overflow mode
    // too — otherwise every non-push re-tile re-scaled the unfixed visible
    // windows into the leftover of the learned overrides (the "squeezed
    // neighbour" the user saw on hover), which is the opposite of the
    // push-on-resize model: neighbours keep their width and protrude.
    const realized = (o.realizedByKey && typeof o.realizedByKey === 'object') ? o.realizedByKey : null;
    const gapHalfA = Math.floor(innerGap / 2);
    const gapHalfB = Math.ceil(innerGap / 2);
    const realizedWidth = (j) => {
        if (!realized) return 0;
        const r = realized[String(keys[j])];
        if (!r) return 0;
        const rw = Math.floor(Number(r.width));
        if (!Number.isFinite(rw) || rw <= 0) return 0;
        const EPS = 1; // tolerate rounding, mirrors applyInnerGapsToRect()
        const padL = (Math.abs(r.x - wa.x) <= EPS) ? 0 : gapHalfA;
        const padR = (Math.abs((r.x + r.width) - (wa.x + wa.width)) <= EPS) ? 0 : gapHalfB;
        const content = rw + padL + padR;
        return Math.max(minW, Math.min(wa.width, content));
    };

    let fixed0 = 0;
    let unf0 = 0;
    const end0 = Math.min(n, off0 + visible);
    if (snapMode || pushMode) {
        // Snap distributes over the WHOLE strip: its offset is width-based,
        // so the index-based visible window set would be the wrong basis.
        // Push does too: the anchor's position comes from the resized window,
        // and every other window's width is its own (realized or learned), so
        // nothing here may be re-rescaled. (isSoftWidth stands down in push
        // mode, so the soft check only bites in snap.)
        for (let j = 0; j < n; j++) {
            const w = isSoftWidth(j) ? 0 : (overrideWidth(j) || realizedWidth(j));
            if (w) fixed0 += w; else unf0++;
        }
    } else {
        for (let j = off0; j < end0; j++) {
            const w = isSoftWidth(j) ? 0 : (overrideWidth(j) || realizedWidth(j));
            if (w) fixed0 += w; else unf0++;
        }
    }
    // v0.757: GHOST BUDGET. A ghost lane sits flush at a strip end: its own
    // laneW plus ONE seam share (gapHalf) — the survivor's gap inset supplies
    // the other half, so the ghost-to-window seam is a full innerGap. Each
    // ghost side reserves `laneW + gapHalf` px of the width budget, so the
    // default strip (2 visible columns + a ghost at each end) tiles the work
    // area EXACTLY: 18 + 18 + 897 + 18 + 897 + 18 + 18 = 1884. The sides are
    // PREDICTED from the index-based visible set (the windows outside it are
    // the park/ghost candidates). User-pinned / realized widths are NEVER
    // shrunk: when a remembered width leaves no room, the lane clamps toward
    // the edge or laneOK drops it (the user's choice — a wider window is the
    // user's arrangement, and the ghost is allowed to go away). Engine-stamped
    // (soft) widths take no part in that protection: they are unfixed budget
    // input (v0.759). Push mode stands down (parking stands down too —
    // nothing to ghost).
    const ghostSides = (!pushMode && n > visible)
        ? ((off0 > 0 ? 1 : 0) + (off0 + visible < n ? 1 : 0))
        : 0;
    const ghostReserve = ghostSideReservePx(ghostSides, ghostSliverPx, gapHalfA);
    // Unfixed windows share what is left of the work area. NO proportional
    // rescaling of overrides here: an oversized window keeps its width and
    // protrudes (that is the whole point of overflow mode). v0.759: soft
    // (engine-stamped) keys are unfixed budget input too — the visible ones
    // take the computed share below instead of leaving the leftover as edge
    // gaps at the strip ends.
    const slotW = (unf0 > 0)
        ? Math.max(minW, Math.floor((wa.width - fixed0 - ghostReserve) / unf0))
        : Math.max(minW, Math.floor(wa.width / visible));

    const widths = new Array(n);
    for (let j = 0; j < n; j++) {
        // v0.759: a soft (engine-stamped) key receives the computed share —
        // the stamp cannot freeze the arrangement (that is what left the edge
        // gaps when every visible window carried one). Uniform for parked
        // soft keys too: their cell width only feeds the virtual-position
        // math, and slotW is the planner's own share like any other.
        widths[j] = isSoftWidth(j) ? slotW : (overrideWidth(j) || realizedWidth(j) || slotW);
    }

    let cum = new Array(n + 1);
    cum[0] = 0;
    for (let j = 0; j < n; j++) cum[j + 1] = cum[j] + widths[j];

    // v0.697: GUARANTEED OVERFLOW SLICE. The rightmost window whose virtual
    // slot is cut on the overflow side keeps at least `minSlicePx` of its
    // width visible: when the slack left of the screen edge is thinner, the
    // preceding columns yield width proportionally (never below minW) so the
    // overflow window always shows a clickable slice instead of vanishing
    // behind them. A slot that starts fully off-view is left alone — it stays
    // reachable by panning it into view on activation. The focused window is
    // never shrunk; only the columns before it yield.
    const minSlice = Math.max(0, Math.floor(Number(o.minSlicePx) || 0));
    if (minSlice > 0 && !snapMode && !holdAnchor && !pushMode) {
        let cutJ = -1;
        for (let j = 0; j < n; j++) {
            if (cum[j] >= wa.width) break;          // slot starts off-view: worse, skip
            if (cum[j + 1] > wa.width) { cutJ = j; break; } // first cut slot
        }
        if (cutJ >= 0) {
            const slice = wa.width - cum[cutJ];
            let yieldTotal = 0;
            for (let j = 0; j < cutJ; j++) yieldTotal += widths[j];
            if (slice < minSlice && yieldTotal > 0) {
                const deficit = minSlice - slice;
                const scaled = new Array(cutJ);
                let yielded = 0;
                for (let j = 0; j < cutJ; j++) {
                    const w = Math.max(minW, Math.floor(widths[j] - deficit * (widths[j] / yieldTotal)));
                    scaled[j] = w;
                    yielded += widths[j] - w;
                }
                // Rounding leftovers: take from the largest yielding column.
                let rest = deficit - yielded;
                if (rest > 0) {
                    let big = 0;
                    for (let j = 1; j < cutJ; j++) if (scaled[j] > scaled[big]) big = j;
                    if (scaled[big] > minW) {
                        const take = Math.min(rest, scaled[big] - minW);
                        scaled[big] -= take;
                        rest -= take;
                    }
                }
                if (rest <= 0) {
                    for (let j = 0; j < cutJ; j++) widths[j] = scaled[j];
                }
            }
        }
    }

    cum = new Array(n + 1);
    cum[0] = 0;
    for (let j = 0; j < n; j++) cum[j + 1] = cum[j] + widths[j];
    const total = cum[n];
    const maxOffset = Math.max(0, total - wa.width);

    // Pass 2: ANCHOR — the focused window's exact rect comes FIRST. It is
    // fully visible when possible; the strip pans by the smallest motion
    // from the previous offset (its cut edge snaps to the screen edge only
    // when the feasible range forces it). All other windows' positions are
    // then derived purely from the sizes (pass 3).
    const focusFits = Number.isFinite(fi) && fi >= 0 && fi < n;
    const focusFitsViewport = focusFits && widths[fi] <= wa.width;
    let loBound = 0;
    let hiBound = 0;
    let offset;
    if (pushMode) {
        // The anchor reproduces the resized window's realized x exactly, so the
        // push propagates through the order: the neighbours land end-to-end around
        // the position the grab left it at. Mirrors applyInnerGapsToRect(): a rect
        // flush on the work-area edge carries no left pad. Deliberately NOT clamped
        // to the feasible range — clamping here is what re-anchors the strip on a
        // screen edge and moves the window the user just placed.
        const pr = realized ? realized[pushKeyRaw] : null;
        if (pr && Number.isFinite(pr.x)) {
            const pad = (Math.abs(pr.x - wa.x) <= 1) ? 0 : gapHalfA;
            offset = cum[pushIdx] + pad - (pr.x - wa.x);
        } else {
            offset = _clamp(prevOff, 0, maxOffset);
        }
    } else if (holdAnchor) {
        // v0.703: the reveal keeps the pan it has; only the widths change.
        offset = _clamp(prevOff, 0, maxOffset);
    } else if (snapMode && focusFits) {
        // v0.708: CROPPED-ACTIVATION SLIVER — a cropped activation no longer
        // snaps flush to the work-area edge when that would hide the neighbour
        // on the cropped side entirely. The anchor moves inland by
        // `snapPeekPx` instead, so that neighbour becomes a crossing window
        // (the caller minimizes + ghosts it) and keeps a thin clickable ghost
        // sliver at the edge while the focus stays FULLY visible. Falls back
        // to the v0.698 flush snap when: no sliver requested, no neighbour
        // exists on the cropped side (nothing to keep clickable — an inland
        // shift would only open a wallpaper band), or the focus is so wide
        // there is no room to inland without cutting the focus itself.
        const sliver = Math.max(0, Math.floor(Number(o.snapPeekPx) || 0));
        const hasNb = (o.snapSide === 'right') ? (fi + 1 < n) : (fi - 1 >= 0);
        const room = wa.width - widths[fi];
        const flush = (o.snapSide === 'right')
            ? (cum[fi + 1] - wa.width)   // focus right edge on the viewport right
            : cum[fi];                    // focus left edge on the viewport left
        offset = (sliver > 0 && hasNb && sliver <= room)
            ? ((o.snapSide === 'right') ? (flush + sliver) : (flush - sliver))
            : flush;
    } else if (focusFitsViewport) {
        // Feasible offsets: left edge at/past viewport left and right edge
        // at/before viewport right => offset in [loBound, hiBound]. Take the
        // point closest to the previous pan (smallest motion).
        loBound = cum[fi + 1] - wa.width;
        hiBound = cum[fi];
        offset = _clamp(_clamp(prevOff, loBound, hiBound), 0, maxOffset);
    } else if (focusFits) {
        // Wider than the viewport: full visibility is impossible; show the
        // window's left part (left edge at the viewport left), as far as the
        // strip end allows.
        offset = _clamp(cum[fi], 0, maxOffset);
    } else {
        offset = _clamp(prevOff, 0, maxOffset);
    }

    // Pass 2c: FOCUS HOLD (v0.694) — zero-motion activate. If the focused
    // window is already realized on-screen at the PREVIOUS offset, activating
    // it should cost ZERO motion — only the raise — which is the minimum
    // transition. Its virtual slot may be cut on the overflow side only:
    // Muffin clamps programmatic geometry to the CURRENT monitor, so such a
    // slot lands clamped flush at the monitor edge keeping its width — fully
    // on-screen, just lowered behind its neighbour (the tolerated "behind"
    // state). Re-panning away from that offset (plus the pass-4 push that
    // follows) would move the focused window relative to its neighbour — not
    // the minimum transition. Hold the previous offset instead. The slot must
    // still intersect the viewport (a fully off-view window has to be panned
    // into view) and must not be cut on a PARKING side (there the realized
    // rect slides over the viewport masking neighbours — pass 4's job). When
    // held, the peek slack (2b) and the focus push (4) are skipped so nothing
    // moves: the minor overlap with the lowered neighbour stays by design.
    const parkLeft = (o.parkLeft !== false);
    const parkRight = (o.parkRight !== false);
    const monHold = (o.monitor && typeof o.monitor === 'object') ? o.monitor : null;
    const holdX = (monHold && Number.isFinite(monHold.x)) ? monHold.x : wa.x;
    const holdR = (monHold && Number.isFinite(monHold.right)) ? monHold.right : (wa.x + wa.width);
    let held = false;
    // v0.760: `!untrustedPrev` — a re-derived strip (reset/startup) has no
    // trustworthy pan to hold; see the flag block above.
    if (focusFits && !snapMode && !holdAnchor && !pushMode && !untrustedPrev) {
        const altOff = _clamp(prevOff, 0, maxOffset);
        const pw = widths[fi];
        const waR0 = wa.x + wa.width;
        // v0.695: the hold applies to a window already realized (nearly)
        // fully on THIS monitor — the clamped-behind state. A window parked
        // off-view with just a peek sliver (its realized rect protruding far
        // past the monitor edge) must be panned into view on activation;
        // holding there freezes it off-screen ("no windows move"). Without a
        // realized rect (window gone / caller unknown) the hold declines too:
        // panning into view is the safe minimum.
        const frReal = (o.focusRealized && typeof o.focusRealized === 'object') ? o.focusRealized : null;
        const HOLD_TOL = 64; // CSD/frame extents may overshoot the monitor edge
        const realizedOnScreen = !!(frReal
            && Number.isFinite(frReal.x)
            && Number.isFinite(frReal.width)
            && frReal.x >= holdX - HOLD_TOL
            && frReal.x + frReal.width <= holdR + HOLD_TOL);
        if (pw <= (holdR - holdX)) {
            const px = wa.x + (cum[fi] - altOff);
            const intersectsVp = (px + pw > wa.x) && (px < waR0);
            const cutL = px < wa.x - 1;
            const cutR = px + pw > waR0 + 1;
            // v0.697: SLICE GATE — a second way to earn the hold. An overflow
            // window whose virtual slot still shows a substantial slice
            // (>= HOLD_SLICE_MIN_FRAC of its width) is a deliberate "cut at
            // the screen edge" state (e.g. the half-visible last strip column):
            // activating it must NOT pan the whole strip away from that view —
            // the hold keeps every column side by side and only raises. The
            // gate covers the case v0.695 declines (realized rect protruding),
            // while a thin peek sliver (below the fraction) still pans into
            // view, preserving v0.695.
            const sliceVis = Math.max(0, Math.min(px + pw, waR0) - Math.max(px, wa.x));
            const sliceGated = sliceVis >= HOLD_SLICE_MIN_FRAC * pw;
            // v0.696: the hold declines when raising the focus would COMPLETELY
            // hide an in-view neighbour (the focus's clamped rect fully covers
            // the neighbour's virtual slot). There the frozen arrangement would
            // leave the neighbour behind the focus (masked), so the anchor pan
            // + push rearrange instead: the neighbour ends up flush-left, the
            // focus fully visible beside it, off-view windows park under it.
            let hidesNb = false;
            const fcx = _clamp(px, holdX, holdR - pw);
            for (let j = 0; j < n; j++) {
                if (j === fi) continue;
                const nx0 = wa.x + (cum[j] - altOff);
                if (nx0 + widths[j] <= wa.x || nx0 >= waR0) continue; // off-view
                if (nx0 >= fcx - 1 && nx0 + widths[j] <= fcx + pw + 1) { hidesNb = true; break; }
            }
            // Only a CUT slot needs holding: an uncut slot at altOff is inside
            // the anchor's feasible range, so the anchor already sits there and
            // pass 4 (parking-side push) must still run.
            if (!hidesNb && (cutL || cutR) && intersectsVp && (!cutL || !parkLeft) && (!cutR || !parkRight)
                && (realizedOnScreen || sliceGated)) {
                offset = altOff;
                held = true;
            }
        }
    }

    // Pass 2b: PEEK SLACK (overflow sides only). Muffin clamps programmatic
    // geometry to the X screen, so an off-view neighbour can never truly
    // protrude. Instead the ANCHOR keeps `peekPx` of slack between its cut
    // edge and the screen edge whenever it is snapped to an overflow-side
    // edge with a neighbour off-view there: the neighbour's virtual position
    // then overlaps the viewport, the WM clamps it to the screen edge, and
    // the lowered leftover is a clickable sliver inside the slack.
    const peekPx = Math.max(0, Math.floor(Number(o.peekPx) || 0));
    const scr = (o.screen && typeof o.screen === 'object') ? o.screen : null;
    const scrLeft = (scr && Number.isFinite(scr.left)) ? scr.left : wa.x;
    const scrRight = (scr && Number.isFinite(scr.right)) ? scr.right : (wa.x + wa.width);
    if (!held && !snapMode && !holdAnchor && !pushMode && focusFitsViewport && peekPx > 0) {
        const vpS = offset;
        const vpE = offset + wa.width;
        const gapL = Math.max(0, wa.x - scrLeft);
        const gapR = Math.max(0, scrRight - (wa.x + wa.width));
        // Nearest neighbour off-view on an overflow side <=> the anchor is
        // snapped to that edge (offset == loBound right / hiBound left).
        const hasRightNb = !parkRight && (fi + 1) < n && cum[fi + 1] >= vpE;
        const hasLeftNb = !parkLeft && (fi - 1) >= 0 && cum[fi] <= vpS;
        const loOk = Math.max(0, loBound);
        const hiOk = Math.min(hiBound, maxOffset);
        if (hasRightNb) {
            const slack = Math.max(0, peekPx - gapR);
            if (slack > 0) offset = _clamp(offset + slack, loOk, hiOk);
        } else if (hasLeftNb) {
            const slack = Math.max(0, peekPx - gapL);
            if (slack > 0) offset = _clamp(offset - slack, loOk, hiOk);
        }
    }
    out.offset = offset;

    // Pass 3: VIRTUAL POSITIONS FROM SIZES. Every window gets its cumulative
    // strip position panned by the anchor offset; in-view windows that reach
    // past the work area are reported in `crossingKeys` for lowering.
    const vpStart = offset;
    const vpEnd = offset + wa.width;
    const visIdx = [];
    for (let j = 0; j < n; j++) {
        if (cum[j] < vpEnd && cum[j + 1] > vpStart) visIdx.push(j);
    }

    const focusKey = focusFits ? String(keys[fi]) : null;
    for (let j = 0; j < n; j++) {
        const k = String(keys[j]);
        const rect = {
            x: wa.x + (cum[j] - offset),
            y: wa.y,
            width: widths[j],
            height: wa.height,
        };
        out.rectByKey[k] = applyInnerGapsToRect(rect, wa, innerGap);
        out.keysInOrder.push(k);
    }

    if (visIdx.length) {
        // Off-view windows:
        //  - parking side (inner edge / unknown): pinned exactly on the edge
        //    visible window (caller lowers them) so nothing leaves this
        //    monitor.
        //  - overflow side: kept at their TRUE strip position above; the WM
        //    clamps it to the screen edge and the caller lowers them. With
        //    the anchor's peek slack the clamped leftover stays clickable.
        const inView = new Set(visIdx);
        const leftRect = out.rectByKey[String(keys[visIdx[0]])];
        const rightRect = out.rectByKey[String(keys[visIdx[visIdx.length - 1]])];
        const parkedCopier = Object.create(null); // parked key -> edge key it copies
        for (let j = 0; j < n; j++) {
            if (inView.has(j)) continue;
            const k = String(keys[j]);
            const onLeft = (cum[j + 1] <= vpStart);
            // In push mode parking stands down: a window the resize pushed off the
            // screen must stay pushed. Parking would copy the edge window's rect and
            // pull it back on-screen, which is the opposite of the push promise.
            if (!pushMode && (onLeft ? parkLeft : parkRight)) {
                const edgeKey = String(keys[onLeft ? visIdx[0] : visIdx[visIdx.length - 1]]);
                const edge = onLeft ? leftRect : rightRect;
                out.rectByKey[k] = { x: edge.x, y: edge.y, width: edge.width, height: edge.height };
                parkedCopier[k] = edgeKey;
                // v0.743: the parked side — the caller's ghost marks a parked
                // slot with a thin sliver at THIS edge, never the full copy.
                out.parkSideByKey[k] = onLeft ? 'left' : 'right';
            }
            out.offscreenKeys.push(k);
        }

        // Crossing: in-view windows whose rect reaches past the work area —
        // protruding past the screen edge or onto the neighboring monitor.
        // Their virtual rect is kept (the WM clamps what it can) and the
        // caller lowers them to the VERY BOTTOM, so a window that spills
        // onto the other monitor can never mask windows living there.
        // The focused window is never lowered.
        // Pass 4: OVERLAP-FREE FOCUS (v0.693). Muffin clamps a window whose
        // rect was cut on the PARKING side back onto the work-area edge while
        // KEEPING its width, so that neighbour's realized rect slides into the
        // focused window — the focus then masks a window the user expects to
        // see beside it (the "Brave overwrites nemo+terminal" bug). Only the
        // focused window is pushed: it is moved clear of the realized rects of
        // its in-view neighbours that were cut on a parking side, and yields
        // width when the push would leave the monitor (never below minW). If
        // no clear spot exists at >= minW the push is reverted and the overlap
        // is accepted (the neighbour is lowered by the crossing rule anyway).
        // Not obstacles: parked windows (invisible under their copier) and
        // overflow-side cut windows (intended protrusion, lowered by design —
        // including the peek-slack neighbour).
        const mon = (o.monitor && typeof o.monitor === 'object') ? o.monitor : null;
        const monX = (mon && Number.isFinite(mon.x)) ? mon.x : wa.x;
        const monR = (mon && Number.isFinite(mon.right)) ? mon.right : (wa.x + wa.width);
        const monW = monR - monX;
        const waR = wa.x + wa.width;
        // v0.694: a HELD focus (zero-motion activate) is never pushed — the
        // promise is that nothing moves when focus lands on an already
        // realized window; its overlap with lowered neighbours stays.
        // v0.706: with minimize-offscreen on, pass 4 stands down entirely.
        // Every obstacle source is an in-view window CUT on a work-area edge
        // (a crossing candidate), and the caller minimizes exactly those with
        // a ghost: they have no on-screen rect to mask anything, so the
        // flush-clamped-neighbour scenario this pass exists for cannot occur.
        // Pushing the focus for a phantom neighbour is what shoved a hovered
        // window onto its in-view neighbour (observed: nemo pushed left onto
        // Brave because the cut-right terminal counted as a flush-right
        // obstacle). With the setting off the old lower/park behavior keeps
        // the v0.693 push.
        const minimizeOffscreen = !!o.minimizeOffscreen;
        if (focusKey && !held && !snapMode && !holdAnchor && !pushMode && !minimizeOffscreen) {
            const fr = out.rectByKey[focusKey];
            const focusUncut = fr.x >= wa.x - 1 && fr.x + fr.width <= waR + 1;
            const obstacles = [];
            if (focusUncut) {
                for (const j of visIdx) {
                    const k = String(keys[j]);
                    if (k === focusKey || parkedCopier[k]) continue;
                    const r = out.rectByKey[k];
                    if (r.width > monW) continue; // cannot be realized on-screen
                    if (parkLeft && r.x < wa.x - 1) {
                        // cut left => realized flush-left, same width
                        obstacles.push({ left: wa.x, right: wa.x + r.width });
                    } else if (parkRight && r.x + r.width > waR + 1) {
                        // cut right => realized flush-right, same width
                        obstacles.push({ left: waR - r.width, right: waR });
                    }
                }
            }
            if (obstacles.length) {
                const snapX = fr.x;
                const snapW = fr.width;
                for (let guard = 0; guard <= obstacles.length; guard++) {
                    let moved = false;
                    for (const ob of obstacles) {
                        if (!(fr.x < ob.right && ob.left < fr.x + fr.width)) continue;
                        if (ob.right <= fr.x + fr.width) fr.x = ob.right;
                        else fr.x = ob.left - fr.width;
                        moved = true;
                    }
                    if (!moved) break;
                }
                // Feasibility: keep >= minW of width on the monitor, else revert.
                let ok = true;
                if (fr.x + fr.width > monR) {
                    ok = (monR - fr.x) >= minW;
                    if (ok) fr.width = monR - fr.x;
                } else if (fr.x < monX) {
                    ok = (fr.x + fr.width - monX) >= minW;
                    if (ok) { fr.width = fr.x + fr.width - monX; fr.x = monX; }
                }
                if (!ok) { fr.x = snapX; fr.width = snapW; }
                // v0.706: push safety. The pushed focus must not land ON TOP of
                // any other window's rect: shoving the focus clear of one
                // neighbour into another trades a tolerable overlap (the
                // neighbour is lowered by the crossing rule) for a worse one —
                // an in-view window masked by the focus. If the pushed spot
                // overlaps anything, revert to the pre-push rect.
                if (ok) {
                    for (let j = 0; j < n; j++) {
                        const k = String(keys[j]);
                        if (k === focusKey) continue;
                        // Parked windows are invisible (they copy their edge
                        // window's rect and sit under it / minimized): a
                        // pushed focus over a parked rect is not a visible
                        // overlap, and the parked rect may even be stale
                        // (copied pre-push). Only real rects count.
                        if (parkedCopier[k]) continue;
                        const r = out.rectByKey[k];
                        if (!r) continue;
                        if (fr.x < r.x + r.width && r.x < fr.x + fr.width) {
                            fr.x = snapX; fr.width = snapW;
                            break;
                        }
                    }
                }
            }
        }

        const EPS = 1;
        for (const j of visIdx) {
            const k = String(keys[j]);
            if (k === focusKey) continue;
            const r = out.rectByKey[k];
            if (r.x < wa.x - EPS ||
                r.x + r.width > wa.x + wa.width + EPS ||
                r.y < wa.y - EPS ||
                r.y + r.height > wa.y + wa.height + EPS) {
                out.crossingKeys.push(k);
            }
        }

        // v0.753: STRAND GUARD. A slot can end up FULLY outside this monitor's
        // work area (observed: a mon1 strip window planned at x5746 while the
        // work area ends ~3822). If such a slot is left in-view or crossing, the
        // engine snaps it raw to that off-screen position: the WM does not
        // reliably clamp a snapToRect that is entirely off every monitor, the
        // window lands with no frame on this screen, its frame-majority monitor
        // flips, and it drops out of the strip for good (survives even
        // reset-layout). That is the seed of the whole Alt+Tab re-tiling mess:
        // one far-off slot strands a window and cascades a membership rewrite.
        //
        // The fix is RECLASSIFY-ONLY. An off-view slot that is ALREADY in
        // offscreenKeys is legitimate: overflow- and push-mode windows are kept
        // at their true virtual position on purpose (see the Pass 3 off-view
        // block), and the caller parks them — with the v0.752 park-snap clamp it
        // already applies — so their far virtual x never becomes a raw snap.
        // Those rects must be left untouched. We only intervene for a slot that
        // ended fully out but was NOT classified off-view: pull it out of the
        // snap path by marking it off-view so the caller parks it, and give it a
        // park side so its ghost sliver lands on-screen. We never move the rect.
        for (let j = 0; j < n; j++) {
            const k = String(keys[j]);
            if (k === focusKey) continue; // never strand/reclassify the focus
            const r = out.rectByKey[k];
            if (!r || !Number.isFinite(r.x) || !Number.isFinite(r.width)) continue;
            const fullyOutRight = r.x >= wa.x + wa.width + EPS;
            const fullyOutLeft = r.x + r.width <= wa.x - EPS;
            if (!fullyOutRight && !fullyOutLeft) continue;
            // Already off-view: legitimate overflow/push virtual position — the
            // caller parks and clamps it; leave the rect exactly as emitted.
            if (out.offscreenKeys.indexOf(k) >= 0) continue;
            // In-view or crossing but fully off the work area: reclassify so the
            // caller parks it instead of snapping it off-screen.
            out.offscreenKeys.push(k);
            const ci = out.crossingKeys.indexOf(k);
            if (ci >= 0) out.crossingKeys.splice(ci, 1);
            if (!out.parkSideByKey[k]) out.parkSideByKey[k] = fullyOutRight ? 'right' : 'left';
        }

        // Pass 5: v0.745 PARK COLLAPSE (see packCollapseParked) — the park
        // set is this plan's off-view slots plus crossing slots that the
        // caller's LIVE-HANG rule would minimize anyway (mirrored here so a
        // window that stays a real protruding window keeps its cell in the
        // budget; with no monitor list the mirror declines and only fully
        // off-view slots collapse). The focus is the anchor: it does not
        // move, gaps close toward it from both sides.
        if (minimizeOffscreen) {
            const mon5 = (o.monitor && typeof o.monitor === 'object') ? o.monitor : null;
            const mon5X = (mon5 && Number.isFinite(Number(mon5.x))) ? Number(mon5.x) : wa.x;
            const mon5W = (mon5 && Number.isFinite(Number(mon5.width))) ? Number(mon5.width) : wa.width;
            const mon5R = (mon5 && Number.isFinite(Number(mon5.right))) ? Number(mon5.right) : mon5X + mon5W;
            const liveHangable = (r) => {
                if (!r || !(r.width > 0) || !mon5 || !monitorList.length) return false;
                const rx0 = r.x, rx1 = r.x + r.width;
                const own = Math.max(0, Math.min(rx1, mon5R) - Math.max(rx0, mon5X));
                if (own * 2 <= r.width) return false;      // majority must stay on own monitor
                for (const g of monitorList) {
                    if (g.x === mon5X && g.width === mon5W) continue; // the strip's own monitor
                    const ox = Math.max(0, Math.min(rx1, g.x + Number(g.width)) - Math.max(rx0, Number(g.x)));
                    if (ox > 1) return false;               // overhang reaches a neighbour
                }
                return true;
            };
            const parkSet = new Set();
            const crossOk = new Set();
            for (const k of out.offscreenKeys) parkSet.add(String(k));
            for (const k of out.crossingKeys) {
                const kS = String(k);
                if (liveHangable(out.rectByKey[kS])) crossOk.add(kS);
                else parkSet.add(kS);
            }
            if (focusKey) parkSet.delete(focusKey);
            if (parkSet.size && parkSet.size < n) {
                const r5 = packCollapseParked({
                    keys, workArea: wa, widths, innerGap, laneW: ghostSliverPx,
                    mon: { l: mon5X, r: mon5R },
                    parkSet, anchorIdx: fi, offset, rects: out.rectByKey,
                    sides: out.parkSideByKey, crossOkKeys: crossOk,
                });
                if (r5.ok) {
                    for (const kS in r5.rects) out.rectByKey[kS] = r5.rects[kS];
                    for (const kS in r5.lanes) out.ghostLaneByKey[kS] = r5.lanes[kS];
                    out.collapsedKeys = keys.filter((q) => parkSet.has(String(q))).map(String);
                    // A collapsed crossing is a PARK now (the engine will
                    // minimize it) — it leaves crossingKeys for offscreenKeys.
                    for (const kS of out.collapsedKeys) {
                        const ci = out.crossingKeys.findIndex((q) => String(q) === kS);
                        if (ci >= 0) {
                            out.crossingKeys.splice(ci, 1);
                            if (out.offscreenKeys.indexOf(kS) < 0) out.offscreenKeys.push(kS);
                        }
                    }
                }
            }
        }
    } else {
        // Defensive: never happens with a sane work area (the window at
        // `offset` always overlaps the viewport), but park everything on the
        // leftmost window rather than emitting unpositioned rects.
        const leftRect = out.rectByKey[String(keys[0])];
        for (let j = 0; j < n; j++) {
            const k = String(keys[j]);
            out.rectByKey[k] = { x: leftRect.x, y: leftRect.y, width: leftRect.width, height: leftRect.height };
            out.parkSideByKey[k] = 'left';
            out.offscreenKeys.push(k);
        }
    }

    return out;
}

/**
 * v0.703: REVEAL EDGE SHRINK — the smallest shrink that gives an off-view strip
 * window the band Muffin forces it to keep on screen.
 *
 * The strip fills the work area as the windows are (learned overrides win, the
 * realized frame is the fallback, an even share otherwise), so the in-view
 * windows reach the overflow edge and Muffin's mandatory band for the off-view
 * window lands on top of them: the sliver exists but is covered. The band only
 * becomes visible when the in-view windows stop `band + innerGap` before the
 * work-area edge. This reports the minimum yield that achieves that — never a
 * grow, never below the tile minimum, and only when the change is within
 * `maxShrinkPx` (a change over the limit is reported, not distributed).
 *
 * Only the side where the strip order puts the reveal window PAST the in-view
 * windows can be freed this way: shrinking a window moves every later window
 * left, so it can only open space at the far edge. A window lying before the
 * first in-view window (a left-side reveal) can only be revealed by panning, so
 * that case reports no yields.
 *
 * @param {object} opts winKeys (strip order), workArea, columns, innerGap,
 *   minWidth, widthOverrides, realizedByKey, offset, maxShrinkPx, parkLeft,
 *   parkRight
 * @returns {object|null} null for an empty strip or a missing work area. Otherwise
 *   { side, revealKey, bandPx, needPx, freePx, deficitPx, maxShrinkPx, qualifies,
 *     reason, yields } where freePx is the region between the edge and the last
 *   yielding window, needPx = bandPx + innerGap, deficitPx = needPx - freePx,
 *   reason explains why `qualifies` is false, and yields =
 *   [{ key, from, to, px }] (empty unless the plan can be applied).
 */
function computeRevealEdgeShrink(opts) {
    const o = (opts && typeof opts === 'object') ? opts : Object.create(null);
    const keys = Array.isArray(o.winKeys) ? o.winKeys : [];
    const n = keys.length;
    const wa = o.workArea;
    if (!n || !wa || !(wa.width > 0)) return null;

    const cols = _clamp(Math.floor(Number(o.columns) || 2), 1, 8);
    const visible = Math.min(cols, n);
    const minW = Math.max(40, Math.floor(Number(o.minWidth) || 40));
    const innerGap = Math.max(0, Math.floor(Number(o.innerGap) || 0));
    const maxPx = Math.max(1, Math.floor(Number(o.maxShrinkPx) || 60));

    const overrides = (o.widthOverrides && typeof o.widthOverrides === 'object') ? o.widthOverrides : null;
    const realized = (o.realizedByKey && typeof o.realizedByKey === 'object') ? o.realizedByKey : null;

    // The fill as it is: the same width resolution the overflow layout uses
    // (override wins, realized frame is the fallback, an even share otherwise).
    const overrideWidth = (j) => {
        const ow = Math.floor(Number(overrides ? overrides[String(keys[j])] : 0));
        if (!Number.isFinite(ow) || ow <= 0) return 0;
        return Math.max(minW, ow);
    };
    const gapHalfA = Math.floor(innerGap / 2);
    const gapHalfB = Math.ceil(innerGap / 2);
    const realizedWidth = (j) => {
        if (!realized) return 0;
        const r = realized[String(keys[j])];
        if (!r) return 0;
        const rw = Math.floor(Number(r.width));
        if (!Number.isFinite(rw) || rw <= 0) return 0;
        const EPS = 1; // tolerate rounding, mirrors applyInnerGapsToRect()
        const padL = (Math.abs(r.x - wa.x) <= EPS) ? 0 : gapHalfA;
        const padR = (Math.abs((r.x + r.width) - (wa.x + wa.width)) <= EPS) ? 0 : gapHalfB;
        return Math.max(minW, Math.min(wa.width, rw + padL + padR));
    };

    const widths = new Array(n);
    for (let j = 0; j < n; j++) widths[j] = overrideWidth(j) || realizedWidth(j) || 0;
    let fixed = 0;
    let unf = 0;
    for (let j = 0; j < n; j++) {
        if (widths[j]) fixed += widths[j]; else unf++;
    }
    const slotW = (unf > 0)
        ? Math.max(minW, Math.floor((wa.width - fixed) / unf))
        : Math.max(minW, Math.floor(wa.width / visible));
    for (let j = 0; j < n; j++) if (!widths[j]) widths[j] = slotW;

    const cum = new Array(n + 1);
    cum[0] = 0;
    for (let j = 0; j < n; j++) cum[j + 1] = cum[j] + widths[j];
    const maxOffset = Math.max(0, cum[n] - wa.width);
    const offset = _clamp(Math.floor(Number(o.offset) || 0), 0, maxOffset);

    const vpStart = offset;
    const vpEnd = offset + wa.width;
    const visIdx = [];
    for (let j = 0; j < n; j++) {
        if (cum[j] < vpEnd && cum[j + 1] > vpStart) visIdx.push(j);
    }

    const plan = {
        side: null,
        revealKey: null,
        bandPx: 0,
        needPx: 0,
        freePx: 0,
        deficitPx: 0,
        maxShrinkPx: maxPx,
        qualifies: false,
        reason: '',
        yields: [],
    };
    if (!visIdx.length) {
        plan.reason = 'no window in view';
        return plan;
    }

    // The window whose forced band lands on an edge, and the windows that could
    // yield for it. Parking sides are not candidates: their off-view window is
    // parked on top of the edge window by design, and the region there belongs to
    // the neighbour monitor. A window that is itself in view needs nothing: an
    // in-view window is raised, so whatever slice it keeps is already visible.
    const coverageRight = (beforeIdx) => {
        let end = -1;
        for (const k of beforeIdx) {
            const r = realized && realized[String(keys[k])];
            const e = r ? Math.floor(r.x + r.width) : (wa.x + cum[k + 1] - offset);
            if (e > end) end = e;
        }
        if (end < 0) end = wa.x; // nothing before it: the edge region is free
        return Math.min(end, wa.x + wa.width);
    };
    const coverageLeft = (afterIdx) => {
        let start = -1;
        for (const k of afterIdx) {
            const r = realized && realized[String(keys[k])];
            const s = r ? Math.floor(r.x) : (wa.x + cum[k] - offset);
            if (start < 0 || s < start) start = s;
        }
        if (start < 0) start = wa.x; // nothing after it: the edge region is free
        return Math.max(start, wa.x);
    };

    const candidate = (side) => {
        const isRight = (side === 'right');
        if (isRight ? (o.parkRight !== false) : (o.parkLeft !== false)) return null;

        let j = -1;
        if (isRight) {
            // First slot starting at/past the right edge: fully off-view, so Muffin
            // pulls it back to the band position at the edge.
            for (let k = 0; k < n; k++) {
                if (cum[k] >= vpEnd) { j = k; break; }
            }
            if (j < 0) return null; // nothing off-view on this side
            const b = minOnscreenBandPx(widths[j]);
            const yieldIdx = visIdx.filter((k) => k < j);
            const f = (wa.x + wa.width) - coverageRight(yieldIdx);
            return { side, index: j, bandPx: b, needPx: b + innerGap, freePx: f,
                deficitPx: b + innerGap - f, yieldIdx };
        }

        // Left edge: the first slot ending at/past the left edge. Shrinking moves
        // every later window LEFT, so this side can never be opened by shrinking;
        // it is reported so the caller can say so.
        for (let k = 0; k < n; k++) {
            if (cum[k + 1] <= vpStart) { j = k; break; }
        }
        if (j < 0) return null;
        const b = minOnscreenBandPx(widths[j]);
        const f = coverageLeft(visIdx.filter((k) => k > j)) - wa.x;
        return { side, index: j, bandPx: b, needPx: b + innerGap, freePx: f,
            deficitPx: b + innerGap - f, yieldIdx: [] };
    };

    const candidates = [candidate('right'), candidate('left')].filter(Boolean);
    if (!candidates.length) {
        plan.reason = 'no window reaches an overflow edge (band region already free)';
        return plan;
    }

    // Prefer the side that can actually be freed by shrinking within the limit,
    // then any shrinkable candidate, then the first one for the report.
    const pick = candidates.find((c) => c.yieldIdx.length && c.deficitPx > 0 && c.deficitPx <= maxPx)
        || candidates.find((c) => c.yieldIdx.length && c.deficitPx > 0)
        || candidates[0];

    plan.side = pick.side;
    plan.revealKey = String(keys[pick.index]);
    plan.bandPx = pick.bandPx;
    plan.needPx = pick.needPx;
    plan.freePx = pick.freePx;
    plan.deficitPx = pick.deficitPx;

    if (plan.deficitPx <= 0) {
        plan.reason = 'band region already free';
        return plan;
    }
    if (!pick.yieldIdx.length) {
        plan.reason = 'cannot be freed by shrinking (the window is before the visible windows; pan instead)';
        return plan;
    }
    if (plan.deficitPx > maxPx) {
        plan.reason = `deficit ${plan.deficitPx}px is over the ${maxPx}px limit`;
        return plan;
    }

    // Only the in-view windows before the reveal window can yield (shrinking the
    // window to reveal would change its own band, and a window before the viewport
    // is not in view). Proportional, never below the tile minimum, never a grow.
    const yieldIdx = pick.yieldIdx;
    const yieldTotal = yieldIdx.reduce((s, j) => s + widths[j], 0);
    if (yieldTotal <= 0) {
        plan.reason = 'nothing can yield';
        return plan;
    }

    const scaled = yieldIdx.map((j) => ({
        key: String(keys[j]),
        from: widths[j],
        to: Math.max(minW, widths[j] - Math.floor(plan.deficitPx * (widths[j] / yieldTotal))),
    }));
    let given = scaled.reduce((s, y) => s + (y.from - y.to), 0);
    let rest = plan.deficitPx - given;
    if (rest > 0) {
        for (const y of scaled) {
            const can = y.to - minW;
            if (can <= 0) continue;
            const take = Math.min(rest, can);
            y.to -= take;
            rest -= take;
            if (rest <= 0) break;
        }
    }
    if (rest > 0) {
        plan.reason = 'the tile minimum blocks the yield';
        return plan;
    }

    for (const y of scaled) y.px = y.from - y.to;
    plan.yields = scaled;
    plan.qualifies = true;
    plan.reason = 'ok';
    return plan;
}

/**
 * v0.702: does the REALIZED arrangement contain visible overlap?
 *
 * A valid strip lays its slots end to end with the inner gap between them, so two
 * consecutive windows in strip order can never overlap. An interactive resize changes
 * only the width — the window stays where it was — so the arrangement can still be in
 * order while overlapping its neighbour. That is the state the user described: after a
 * resize the strip stays overlapped until another window is activated. The zero-motion
 * blessing must therefore decline, so the layout recomputes at resize end.
 *
 * Off-view windows are not checked: a parked window shares its copier's edge rect by
 * design (the tolerated hidden overlap), and a window cut at the screen edge keeps its
 * width past the viewport. Only pairs whose rects intersect the viewport are compared,
 * because that is what "visible overlap" means.
 *
 * Overlap is a real rect intersection, not just an x collision: the live strip can hold
 * windows in different rows (a stacked pair that never covers each other on screen), and
 * that must not be mistaken for the resize-left state.
 *
 * @param {string[]} keysInOrder strip order
 * @param {object} rects key -> realized frame rect
 * @param {object} opts viewLeft, viewRight, tol, parkedKeys
 * @returns {boolean} true when a visible pair overlaps
 */
function realizedStripOverlaps(keysInOrder, rects, opts = {}) {
    const tol = Number.isFinite(opts.tol) ? opts.tol : 8;
    const viewLeft = Number.isFinite(opts.viewLeft) ? opts.viewLeft : 0;
    const viewRight = Number.isFinite(opts.viewRight) ? opts.viewRight : 0;
    const parked = new Set((opts.parkedKeys || []).map(String));

    const inView = (r) => !!(r && Number.isFinite(r.x) && Number.isFinite(r.width)
        && r.x + r.width > viewLeft && r.x < viewRight);

    for (let i = 0; i + 1 < keysInOrder.length; i++) {
        const ka = String(keysInOrder[i]);
        const kb = String(keysInOrder[i + 1]);
        if (parked.has(ka) || parked.has(kb)) continue;
        const a = rects[ka];
        const b = rects[kb];
        if (!inView(a) || !inView(b)) continue;

        const xHits = b.x - (a.x + a.width) < -tol;
        // Rows are only known when both rects carry y/height. Without them the strip is
        // assumed to be a single row (the strip model), so x decides on its own.
        const sameRow = !(Number.isFinite(a.y) && Number.isFinite(a.height)
            && Number.isFinite(b.y) && Number.isFinite(b.height));
        const yHits = sameRow || b.y - (a.y + a.height) < -tol;
        if (xHits && yHits) return true;
    }
    return false;
}

/**
 * Strip-order comparator that recovers the user's window arrangement from
 * PHYSICAL positions. Used as the fallback when no explicit strip order is
 * persisted (the session reset nulls the saved order on every cinnamon restart,
 * and Muffin reassigns the stable-sequence keys each restart). Frame rects DO
 * survive a restart, so sorting windows by x keeps the user's layout across
 * restarts and ghost restores; sorting by key alone scrambled it.
 *
 * Compares by x, then y; falls back to the numeric key when either rect is
 * missing or non-finite (e.g. an unmapped window whose frame is unavailable).
 * Pure and side-effect free so it can be unit-tested directly.
 *
 * @param {{rect: ?{x:number,y:number}, key: *}} a first window descriptor
 * @param {{rect: ?{x:number,y:number}, key: *}} b second window descriptor
 * @returns {number} negative if a sorts before b, positive if after, 0 if equal
 */
function compareWindowsByPosition(a, b) {
    const ra = a && a.rect;
    const rb = b && b.rect;
    if (ra && rb && Number.isFinite(ra.x) && Number.isFinite(rb.x)) {
        if (ra.x !== rb.x) return ra.x - rb.x;
        if (Number.isFinite(ra.y) && Number.isFinite(rb.y) && ra.y !== rb.y) return ra.y - rb.y;
    }
    const ka = Number(a && a.key);
    const kb = Number(b && b.key);
    if (Number.isFinite(ka) && Number.isFinite(kb)) return ka - kb;
    return 0;
}

/**
 * v0.730: is a rect FULLY inside the work area (within tol px)? This is the
 * click-activation predicate: a fully-visible strip window clicked anywhere
 * must NOT move the arrangement (side-by-side copy/paste layouts get
 * disrupted by surprise retiles); only windows hanging past the work-area
 * edge activate through a click.
 */
function rectFullyInWorkArea(rect, workArea, tol = 2) {
    const t = Math.max(0, Math.floor(Number(tol) || 0));
    const r = rect && Number.isFinite(Number(rect.x)) && Number.isFinite(Number(rect.y))
        && Number.isFinite(Number(rect.width)) && Number.isFinite(Number(rect.height))
        ? { x: Math.floor(rect.x), y: Math.floor(rect.y), width: Math.floor(rect.width), height: Math.floor(rect.height) }
        : null;
    const a = workArea && Number.isFinite(Number(workArea.x)) && Number.isFinite(Number(workArea.y))
        && Number.isFinite(Number(workArea.width)) && Number.isFinite(Number(workArea.height))
        ? { x: Math.floor(workArea.x), y: Math.floor(workArea.y), width: Math.floor(workArea.width), height: Math.floor(workArea.height) }
        : null;
    if (!r || !a || r.width <= 0 || r.height <= 0) return false;
    return r.x >= a.x - t && r.y >= a.y - t
        && r.x + r.width <= a.x + a.width + t
        && r.y + r.height <= a.y + a.height + t;
}

/**
 * v0.730: hit-test — which strip window owns this point. rects is key ->
 * REALIZED frame rect only (parked/fake rects must never be hit: their owner
 * is not clickable there). A live-hang window's visible sliver IS inside its
 * frame rect, so it hits naturally. Deterministic on overlap: smallest
 * containing area wins, then the key order for equal areas.
 * @returns {?string} the winning key, or null when no rect contains the point
 */
function keyAtPoint(rectsByKey, x, y) {
    const px = Number(x), py = Number(y);
    if (!Number.isFinite(px) || !Number.isFinite(py) || !rectsByKey) return null;
    let bestKey = null, bestArea = Infinity;
    for (const key in rectsByKey) {
        const r = rectsByKey[key];
        if (!r || !Number.isFinite(Number(r.x)) || !Number.isFinite(Number(r.y))
            || !Number.isFinite(Number(r.width)) || !Number.isFinite(Number(r.height))) continue;
        if (r.width <= 0 || r.height <= 0) continue;
        if (px < r.x || px >= r.x + r.width || py < r.y || py >= r.y + r.height) continue;
        const area = r.width * r.height;
        if (area < bestArea || (area === bestArea && bestKey !== null && String(key) < String(bestKey))) {
            bestKey = String(key); bestArea = area;
        }
    }
    return bestKey;
}

/**
 * v0.731: which monitor contains this point (Muffin has NO
 * get_monitor_at_point — v0.730 guessed it and the whole click-activation
 * path died silently). geoms is an index-ordered array of monitor
 * geometries; first containing monitor wins (overlaps only exist in the
 * screen union; the primary comes first in Muffin's order). null when the
 * point is in dead space (gap between differently-sized monitors).
 */
function monitorAtPoint(geoms, x, y) {
    const px = Number(x), py = Number(y);
    if (!Array.isArray(geoms) || !Number.isFinite(px) || !Number.isFinite(py)) return null;
    for (let i = 0; i < geoms.length; i++) {
        const g = geoms[i];
        if (!g || !Number.isFinite(Number(g.x)) || !Number.isFinite(Number(g.y))
            || !Number.isFinite(Number(g.width)) || !Number.isFinite(Number(g.height))) continue;
        if (px >= g.x && px < g.x + g.width && py >= g.y && py < g.y + g.height) return i;
    }
    return null;
}

// ---------------------------------------------------------------------------
// v0.743: seam-safety and ghost-sliver geometry (pure, unit-tested).
// ---------------------------------------------------------------------------

// ANY-TOUCH seam guard predicate. True when `rect` reaches into ANY monitor
// other than the one containing the strip's work area `wa` (2px seam
// tolerance; the y ranges must overlap). The engine never programmatically
// places a window on a rect that REACHES into a neighbouring monitor:
// Muffin clamps at the SCREEN edge, not the monitor edge, so mid-screen a
// straddling programmatic rect lands on the neighbour (observed 2026-12-18:
// a snap plan put a slot 914px onto mon0 and the engine snapped it across
// the seam). A slot whose excess is off-SCREEN (no monitor there — the
// overflow side of the leftmost/rightmost monitor) returns false: that clamp
// IS safe. `monitors` is the array of monitor geometries; when `wa` is
// contained by no monitor the guard has no reference frame and stays inert.
function rectTouchesOtherMonitor(rect, wa, monitors) {
    if (!rect || !wa || !Array.isArray(monitors) || monitors.length <= 1) return false;
    const ownContains = (g) => !!(g && g.x <= wa.x && wa.x + wa.width <= g.x + g.width
        && g.y <= wa.y && wa.y + wa.height <= g.y + g.height);
    let ownFound = false;
    for (const g of monitors) {
        if (ownContains(g)) { ownFound = true; break; }
    }
    if (!ownFound) return false;
    for (const g of monitors) {
        if (ownContains(g)) continue; // the strip's own monitor never counts
        if (!g) continue;
        const yOverlap = Math.min(rect.y + rect.height, g.y + g.height) - Math.max(rect.y, g.y);
        if (yOverlap <= 0) continue;
        const ox = Math.min(rect.x + rect.width, g.x + g.width) - Math.max(rect.x, g.x);
        if (ox > 2) return true;
    }
    return false;
}

// GHOST SLIVER geometry for a parked or seam-touching minimized slot. The
// slot's full rect must NEVER be ghosted wholesale: a parked slot's rect is
// a copied edge rect (full monitor width) and a straddle rect's clipped clone
// was the near-fullscreen ghost (observed 2026-12-18). The sliver is
// `sliverPx` wide, flush on the `clip` edge the slot is cut at, and shows the
// window's edge nearest the viewport — a LEFT sliver shows the window's RIGHT
// edge (the window continues left, off-view), a RIGHT sliver its LEFT edge.
// Returns { slice, target }: `slice` is the on-screen box, `target` places the
// FULL rect so the clone content aligns to the window's real position. Null
// when the inputs cannot form a sliver.
function computeGhostSliver(clip, rect, side, sliverPx) {
    if (!clip || !rect || (side !== 'left' && side !== 'right')) return null;
    const want = Math.floor(Number(sliverPx));
    const def = Math.max(8, Math.min(Math.floor(clip.width), Number.isFinite(want) && want > 0 ? want : 18));
    const slice = (side === 'left')
        ? { x: clip.x, y: rect.y, width: def, height: rect.height }
        : { x: clip.x + clip.width - def, y: rect.y, width: def, height: rect.height };
    const target = (side === 'left')
        ? { x: slice.x + slice.width - rect.width, y: rect.y, width: rect.width, height: rect.height }
        : { x: slice.x, y: rect.y, width: rect.width, height: rect.height };
    return { slice, target };
}

// v0.758 GHOST RULE (README: "Fully off-screen: minimized with no ghost").
// A minimized slot keeps its ghost marker ONLY when the slot still PAINTS on
// the physical monitor: either it is not offscreen, or its planned rect
// overlaps the monitor `clip`. A slot FULLY off the monitor is minimized with
// NO ghost — even when the planner emitted a ghost lane marking where it sat
// in the strip (the lane must NOT override this rule; observed: a parked slot
// at x=-1679 fully off the left edge still ghosted an 18px lane clamped to the
// monitor edge). `clip` is the physical monitor rect; when it (or the rect) is
// missing the overlap test declines and an offscreen slot keeps no marker — the
// engine falls back to the work area, so this is a defensive path only.
function slotKeepsGhost(isOffscreen, rect, clip) {
    if (!isOffscreen) return true;
    if (!rect || !clip) return false;
    return rect.x < clip.x + clip.width && rect.x + rect.width > clip.x
        && rect.y < clip.y + clip.height && rect.y + rect.height > clip.y;
}

module.exports = { computeScrollLayout, realizedStripOverlaps, computeRevealEdgeShrink, minOnscreenBandPx, compareWindowsByPosition, rectFullyInWorkArea, keyAtPoint, monitorAtPoint, rectTouchesOtherMonitor, computeGhostSliver, slotKeepsGhost };
/* scrolling-layout.js END */
