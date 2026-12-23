/* engine.js */
// omarchy-scrolling-tile — the scrolling-strip half of the hyprmon split.
//
// Focus rule (spec): if the whole window area is visible, no movement. If the
// activated window lacks its whole area, snap it to the work-area edge it came
// from (side by its realized center vs the monitor center) and place every
// other window by its cumulative offset in strip ORDER.
// Reveal rule (spec): fill as it is, then shrink only, one press, within the
// limit. Shrinks land as width overrides; the anchor is held so the freed band
// region stays at the edge.
// Push-on-resize (v0.704): the window under a live resize grab keeps the
// position the grab left it at; the rest of the strip is placed end-to-end in
// strip order around it, so the width it gains pushes the neighbours away from
// it (earlier windows left, later windows right) until they leave the screen.
// A live MOVE grab skips the retile entirely — the pointer owns the window; the
// release settles it. Drag gestures split at release: Super held = reorder
// (drop-insert on the neighbour under the drop center), plain drag = the
// strip re-snaps. There is NO position memory: the arrangement is always
// re-derived from strip order, widths and the focus.
// Live-hang (v0.727): a crossing window whose cell majority stays on its own
// monitor stays a REAL mapped window flanking off-screen (content keeps
// animating, refocus is a plain click + reveal) instead of minimize+ghost;
// parked slots and majority-elsewhere cells keep the ghost behavior.
// Resize memory (v0.727): width overrides record the realized frame PLUS the
// inner gap (cell-consistent — a drag to W comes back at W).
//
// Hotkeys are optional (enableHotkeys setting, default on): hotkeys.js
// dispatches presses straight into the same
// command dispatcher the file IPC uses (ExternalHooks.execute), so a keypress
// takes one code path whether it came from a hotkey, tile-hookctl.sh, or any
// external script. Off = keyless engine.
// No BSP, no sideviews, no opacity, no borders.

const Main = imports.ui.main;
const Meta = imports.gi.Meta;
const Clutter = imports.gi.Clutter;
const Cinnamon = imports.gi.Cinnamon;   // get_event_state(ev) — modifier state on events
const Mainloop = imports.mainloop;
const GLib = imports.gi.GLib;
const Settings = imports.ui.settings;

const { computeScrollLayout, realizedStripOverlaps, computeRevealEdgeShrink, compareWindowsByPosition, rectFullyInWorkArea, keyAtPoint, monitorAtPoint, rectTouchesOtherMonitor, computeGhostSliver, slotKeepsGhost } = require('./hyprmon/scrolling-layout');
const wu = require('./hyprmon/window-utils');
const { TilingStateIO } = require('./hyprmon/tiling-state-io');
const { connectWindowGrabs } = require('./hyprmon/window-grabs');
const { compileForcedFloatRules } = require('./hyprmon/forced-float-rules');
const { ExternalHooks } = require('./external-hooks');
const { Hotkeys } = require('./hotkeys');
const { EngineLog } = require('./file-log');
const { GhostPreview, intersectRect } = require('./ghost-preview');

const EPS = 1;
const DEBOUNCE_MS = 150;   // reflow debounce per workspace
const PTR_TRANSITION_DELAY_MS = 350; // pointer warp for focus-neighbor-pointer:
// lands after the focus retile (edge snap / restore pan) has settled
const SUPPRESS_MS = 350;   // ignore geometry signals caused by our own applies

// Settings that (re)configure the optional hotkey front-end; any change
// re-syncs the registered keybindings.
const HOTKEY_SETTING_KEYS = [
    'enableHotkeys',
    'focusLeftHotkey', 'focusRightHotkey',
    'transitionLeftHotkey', 'transitionRightHotkey',
    'swapLeftHotkey', 'swapRightHotkey',
    'growLeftHotkey', 'growRightHotkey',
    'shrinkLeftHotkey', 'shrinkRightHotkey',
    'scrollingToggleHotkey', 'revealEdgeHotkey', 'openTerminalHotkey',
    'tilingToggleHotkey', 'gapsToggleHotkey',
    'retileHotkey', 'resetHotkey',
    'floatToggleHotkey', 'defloatAllHotkey',
    'fullscreenToggleHotkey',
    'showStatusHotkey',
];

class Engine {
    #uuid;
    #settings;
    #stateIO;
    #state;

    #lastLayout = Object.create(null);    // wsKey -> monKey -> { keysInOrder, offset, offscreenKeys }
    #scrollOffsets = Object.create(null); // wsKey -> monKey -> prev offset
    #movingWindowKeys = new Set();
    #moveBeginRects = new Map();          // key -> frame rect at move-grab begin (drag-distance check)
    #resizingWindowKeys = new Set();
    #resizeBeginRects = new Map();        // key -> frame rect at resize-grab begin (travel check; v0.766)
    #suppressGeomUntilByKey = Object.create(null);
    #forcedFloatRules = null;
    #winIdByMeta = new WeakMap();
    #nextWinId = 1;
    #schedTimers = Object.create(null);   // wsKey -> Mainloop source id
    #retileRevisions = Object.create(null); // wsKey -> request order
    #timers = new Set();                   // every Mainloop timeout owned by this engine
    #timerGroups = new Map();              // group -> Mainloop source ids
    #restoringEngineMinimizedKeys = new Set(); // async unminimize; keep strip membership
    // v0.762 (D2): keys whose OUR-OWN async minimize hop is still in flight.
    // w.minimize() is asynchronous in Muffin: between the call and the window
    // actually reporting minimized, isMinimized() reads false. Without this
    // set the retile-end reconcile mistook that gap for an EXTERNAL restore,
    // cleared the membership flag, and the next pass re-minimized — the
    // observed "minimize key=N engineMin=false" oscillation (and the failed
    // recoveries that leave a bare gap when Super+Left/Right pans past a slot).
    #minimizingEngineMinimizedKeys = new Set();
    #destroyed = false;
    #activationSequence = 0;               // invalidates delayed restore intent
    #connected = [];                       // [target, handlerId] pairs to disconnect
    #hooks = null;
    #hotkeys = null;   // optional hotkey front-end (enableHotkeys setting)
    // Minimize + ghost preview (hyprland-like off-screen handling). A strip
    // window whose tile is not fully inside the work area is minimized by the
    // engine (never by itself the focused one) and a static ghost — a clipped
    // clone with decorations — marks its spot on global.overlay_group. The
    // ghost is a click target that hands the key back for the pan-reveal
    // ("transit into"). Keys here are engine-minimized ONLY: user-minimized
    // windows drop out of the strip entirely and get no ghost.
    #ghosts = null;
    #engineMinimizedKeys = new Set();
    // v0.765: departed-window identities (slot key -> {cls, ident, width,
    // settledIndex, orderIndex, ts}), parked briefly so a recreated window
    // (app restart: fresh stable sequence + fresh pid) can reclaim its
    // slot's rank and explicit width.
    #departedWindows = new Map();
    // v0.743: keys whose current frame is a known LIE (reset-layout restored
    // them from a park spot; Muffin reasserts the minimized frame). The
    // planner-facing realized table and the park-width stamp skip these until
    // the settle retile has re-placed them. Set by #resetLayout, cleared after
    // the delayed retile consumes it.
    #untrustedFrameKeys = null;
    #untrustedFrameTokens = new Map();
    // v0.750: per-workspace one-shot flags — the FIRST retile for each
    // workspace after startup re-derives widths from the band instead of
    // trusting surviving frames. One workspace must not consume another's
    // startup rebuild semantics.
    #rebuildWidthsWorkspaces = new Set();
    #engLog = null; // v0.751: persistent trail (file-log.js), always on
    #lastAppliedByKey = {}; // v0.752: window key -> {x,width} of the last engine snap (echo guard, width-truth pass)

    // v0.728: HOVER vs ACTIVATION. Under focus-follows-mouse, hovering a
    // window moves the NATIVE focus (the user can type into it) but must not
    // trigger the engine's activation behaviour — no reveal, no pan; only a
    // real activation (pointer press, key press,
    // Alt/Ctrl-driven focus like Alt+Tab) retiles. #lastActivateInputAt is
    // stamped by a stage captured-event handler (button presses only; key
    // events are judged from the live event instead).
    #lastActivateInputAt = 0;
    // v0.728: ACTIVATION TARGET. A window being activated through the async
    // unminimize path (ghost click, keyboard focus-neighbor) is not focused
    // YET; during that window (ms) it is treated as the effective focus by
    // strip snapshots, so an intermediate retile cannot park + re-minimize
    // it (observed: ghost-clicked cinnamon-settings re-minimized 300ms later
    // by an anchor retile whose focus was null).
    #activationTargetKey = null;
    #activationTargetUntil = 0;
    // v0.753/v0.754: TAB-SWITCH TARGET-FIRST RECOVERY. Alt+Tab / Alt+` keyboard
    // switchers AND menu/taskbar/window-list icon clicks are WM-issued: Muffin
    // cycles focus and the engine only learns the target AFTER the focus notify
    // lands (no activation target is set, unlike engine-issued focus-neighbor /
    // ghost-click). That late discovery is why Alt+Tab "skips and jumps" — the
    // target window is not recovered before the re-tile. #tabSwitchPendingUntil
    // is stamped by a modifier-held KEY event AND by a stage button press (the
    // menu-icon-click path — a panel click reaches the Clutter stage, a client-
    // window press does not, so the press stamp covers the switcher icons) and
    // refreshed on each such input while the switch is in flight; the next focus
    // notify inside the window that lands on a DIFFERENT window than the last
    // focus is the tab-switch target and gets target-first recovery (un-minimize
    // + recover width/slot from the settled slot, confirm active, then
    // re-tile). Window ~600ms to cover the async notify arriving after key
    // release / click. #lastFocusKey is the focus-delta discriminator: a switch
    // is a focus CHANGE, not a re-notify of the same window.
    #tabSwitchPendingUntil = 0;
    #tabSwitchTargetKey = null;
    #lastFocusKey = null;
    // v0.728: pending user-restore rechecks (key -> Mainloop source id).
    #engineMinRecheckTimers = Object.create(null);
    // v0.761 (D1): pending async-restore follow-up probes (key -> Mainloop
    // source id). An unminimize() hop can outlive the retile that skipped
    // the still-minimized key; the hop's geometry signals land inside the
    // restore suppression window, so nothing else would ever place the
    // window. Each probe completes the restore and force-retiles once the
    // window maps (bounded with backoff while it does not).
    #restoreFollowupTimers = Object.create(null);
    // v0.762 (D2): pending async-MINIMIZE follow-up probes (key -> Mainloop
    // source id). Mirrors the restore probe: completes the membership once
    // w.minimize() lands, prunes it if the window closes mid-hop, and drops
    // the pending flag if the WM never honors the minimize so the reconcile
    // can treat the window as live instead of holding a lie forever.
    #minimizeFollowupTimers = Object.create(null);
    // v0.730: pending click-activation (press -> release). Pressing a strip
    // window that hangs past the work-area edge activates it even though
    // focus-follows-mouse already focused it (no focus notify follows the
    // click). Held until release, where a drag (grab in flight) vetoes it.
    // v0.744: press/release now come from the hyprmon-edge XI2 click relay
    // (hooks/x-clicks -> ExternalHooks -> ctx.onXClick), NOT from the stage:
    // the Clutter stage never sees presses landing on client windows.
    #pendingClickActivation = null; // { id, ws, mon, key, pressX, pressY, at, clickTime }
    #nextClickId = 1;
    // v0.744: recent edge-action X server press times ("xt"). One physical
    // strip click can reach the engine twice — the helper's focus-edge
    // command and (on the raw-first race) the XI2 relay line for the same
    // press; both carry the identical X server time. First one acts, the
    // duplicate is dropped on an exact match in this ring.
    #recentEdgeXt = [];

    #perfStats = {
        retiles: 0, focusRetiles: 0, retileScheduled: 0,
        gateBlesses: 0, gateOverlapDeclines: 0, gateForced: 0,
        snapBranch: 0, grabSkips: 0, pushRetiles: 0, revealApplies: 0,
    };

    constructor(uuid) {
        this.#uuid = String(uuid || '');
        this.#settings = new Settings.ExtensionSettings(this, this.#uuid);
        this.#stateIO = new TilingStateIO(this.#uuid);
        this.#state = this.#stateIO.loadState() || { version: 2, workspaces: Object.create(null), windowFlags: Object.create(null) };
        if (!this.#state.windowFlags || typeof this.#state.windowFlags !== 'object')
            this.#state.windowFlags = Object.create(null);

        // Session-scoped learned state. Window keys are get_stable_sequence()
        // values, and Muffin REASSIGNS them on every cinnamon --replace: a
        // width recorded for yesterday's key 4 lands on today's unrelated key 4
        // (observed: Brave's sticky 1887px was applied to YouTube on the next
        // session, shrinking it to a 1878px frame). So drop the per-window-key
        // maps at startup — order, learned widths and float flags only carry
        // meaning inside one session. Layout-level state (scrolling toggle,
        // gaps) is not window-keyed and survives.
        this.#state.windowFlags = Object.create(null);
        if (this.#state.workspaces && typeof this.#state.workspaces === 'object') {
            for (const wsSt of Object.values(this.#state.workspaces)) {
                if (!wsSt || !wsSt.sides || typeof wsSt.sides !== 'object') continue;
                for (const sd of Object.values(wsSt.sides)) {
                    if (!sd || !sd.monitors || typeof sd.monitors !== 'object') continue;
                    for (const monSt of Object.values(sd.monitors)) {
                        if (!monSt || typeof monSt !== 'object') continue;
                        monSt.order = null;
                        monSt.widths = Object.create(null);
                        // v0.763: provenance must be wiped WITH the table it
                        // describes. Surviving soft-key entries pointed at
                        // keys whose widths were just cleared (inert but
                        // stale), and a fresh stamp for the same key would
                        // carry a double provenance. Session-scoped, like
                        // order/widths.
                        if (Array.isArray(monSt.autoWidths)) monSt.autoWidths = [];
                        // Memory mode was removed from the product entirely:
                        // retire any coords/pin entries an older state file
                        // still carries so they never linger in the state.
                        delete monSt.coords;
                        delete monSt.pin;
                    }
                }
            }
        }
        this.#save('session-reset');

        for (const k of [
            'scrollingVisibleColumns', 'innerGap', 'outerGap', 'minTileSizePx',
            'revealEdgeMaxShrinkPx', 'resizeStepPx', 'tilingDefaultEnabled',
            'scrollingDefaultEnabled', 'minimizeOffscreenWindows', 'snapPeekPx',
        ]) {
            this.#settings.bindProperty(Settings.BindingDirection.IN, k, k, () => this.#onSettingsChanged(k));
        }
        this.#settings.bindProperty(Settings.BindingDirection.IN, 'forceFloatingRules', 'forceFloatingRules', () => this.#compileRules());
        this.#settings.bindProperty(Settings.BindingDirection.IN, 'terminalCommand', 'terminalCommand', null);
        for (const k of HOTKEY_SETTING_KEYS) {
            this.#settings.bindProperty(Settings.BindingDirection.IN, k, k, () => this.#syncHotkeys());
        }
        this.#compileRules();

        const display = global.display;
        const wm = global.workspace_manager;

        // Muffin's MetaDisplay emits 'window-created' (not Shell's 'window-added').
        this.#connect(display, 'window-created', (d, window) => {
            this.#connectWindowSignals(window);
            this.#inheritDepartedIdentity(window);
            const ws = this.#wsIndex(window);
            if (ws !== null) this.#scheduleRetile(ws, 'window-created');
        });
        // Muffin's MetaDisplay has no 'window-removed' signal either; cleanup
        // lives in the per-window 'unmanaged' handler (as in hyprmon).
        // Activation. A grabbed focus cannot honour the focus rule, so the
        // retile is not scheduled while the pointer owns the window; the
        // grab-end handlers settle it. Activation bookkeeping stays live
        // because focusIndex is read at retile time.
        const onFocusChanged = () => {
            const fw = this.#focusWindow();
            // v0.728: activation-target bookkeeping — once the target has
            // the focus (or the user deliberately activated something else),
            // the transitional protection is over.
            const tgt = this.#activeTargetKey();
            let isTarget = false;
            if (tgt && fw) {
                const fk = String(this.#windowKey(fw));
                isTarget = (fk === tgt);
                if (isTarget || this.#activationIsIntentional()) this.#clearActivationTarget();
            }
            if (!fw) return;
            const k = String(this.#windowKey(fw));
            // v0.754: FOCUS DELTA. A tab switch is a focus CHANGE to a different
            // window, not a re-notify of the same one. Track the last focused key
            // so the recovery below only fires on a genuine switch.
            const focusChanged = this.#lastFocusKey !== null && this.#lastFocusKey !== k;
            this.#lastFocusKey = k;
            if (this.#movingWindowKeys.has(k) || this.#resizingWindowKeys.has(k)) return;
            const ws = this.#wsIndex(fw);
            if (ws === null) return;
            const mon = this.#monIndex(fw);
            if (mon === null) return;
            if (!this.#isTilingEnabled(ws) || !this.#isScrolling(ws, mon)) return;
            // v0.728: HOVER IS NOT ACTIVATION. Pointer-motion focus keeps
            // the native focus (typing works) but the strip does not move:
            // no reveal, no pan. A later click on the same
            // window (or a hotkey) activates properly. A focus landing on the
            // window an engine command is activating is an activation too,
            // however late the notify arrives.
            // v0.743: focus landing on an engine-MINIMIZED window is ALWAYS a
            // deliberate restore — a minimized window has no surface, hover
            // can never reach it — even with no press/key event in scope
            // (external activation tools, wmctrl-style scripts). Without this
            // the restore rides the hover gate and the strip never reflows
            // around the returned window (it stacks onto whatever sits at the
            // old park slot).
            if (!isTarget && !this.#activationIsIntentional() && !this.#engineMinimizedKeys.has(k)) {
                if (this.#sdBool('debugRetileLog', false)) {
                    global.log(`tile-DBG hover-focus key=${k} ws=${ws} mon=${mon} (no retile)`);
                }
                return;
            }
            // v0.754: once the switch window has EXPIRED the target key is stale —
            // clear it so a later switch back to the same window can be recovered
            // again (the re-entrancy guard in #recoverTabSwitchTarget keys off it).
            if (this.#tabSwitchTargetKey !== null && Date.now() >= this.#tabSwitchPendingUntil) {
                this.#tabSwitchTargetKey = null;
            }
            // v0.754: TARGET-FIRST RECOVERY FOR TAB-SWITCH. The focus landed on
            // `k` through a WM-issued switch (Alt+Tab / Alt+` / menu / taskbar /
            // window-list icon click): recent real input armed the switch window,
            // focus CHANGED, and this is NOT an engine-issued activation (no
            // activation target stands in for it). The engine did not place `k`,
            // so it may still be engine-minimized with a park-lie frame. Recover
            // it first — un-minimize + stand in as the activation target +
            // confirm active — and let the recovery force the re-tile so the
            // focus-snap pan runs on honest geometry. Without this the debounced
            // re-tile sees a stale target and the strip "skips and jumps". If
            // there is nothing to recover the target is already live and this
            // falls through to the normal debounced focus re-tile.
            if (!isTarget && focusChanged && Date.now() < this.#tabSwitchPendingUntil) {
                if (this.#recoverTabSwitchTarget(ws, mon, k, fw)) return; // recovery schedules its own retile
            }
            this.#perfStats.focusRetiles++;
            this.#scheduleRetile(ws, 'focus');
        };
        // Muffin exposes focus as the focus-window GObject property (notify::) and
        // as the plain signal in some builds; connect both so activation reaches
        // the rule whichever way this build emits it.
        this.#connect(display, 'notify::focus-window', onFocusChanged);
        this.#connect(display, 'focus-window', onFocusChanged);
        this.#connect(wm, 'active-workspace-changed', () => {
            this.#scheduleRetile(this.#activeWsIndex(), 'workspace-switched');
        });

        // v0.728: stamp real input (button presses anywhere on the stage —
        // includes panel/taskbar clicks) as "user activating". The focus rule
        // fires only for these, never for pointer-motion (hover) focus.
        // Key events count only with Alt/Ctrl held (Alt+Tab & friends, and
        // keyboard switchers handled outside this extension — Muffin applies
        // those focuses asynchronously, with no event in scope by the time the
        // notify lands); plain typing must NOT turn a later hover into an
        // activation.
        // v0.732: THE API FIX. Muffin's Clutter names the event-type getter
        // `type()` (C: clutter_event_type) — `get_event_type()` is GNOME
        // Shell's name and does NOT exist here (verified against Muffin's
        // Clutter-0.typelib). v0.730/0.731 fell back to `ev.type`, which is
        // the function OBJECT, so every comparison below was false and this
        // whole handler never ran — click-activation shipped dead and the
        // try/catch kept it silent. Same trap for modifiers: there is no
        // get_modifiers; Muffin's own JS reads Cinnamon.get_event_state(ev).
        // get_button() and get_coords() DO exist (Cinnamon overview.js /
        // dnd.js use them on captured events verbatim).
        this.#connect(global.stage, 'captured-event', (actor, ev) => {
            try {
                let t = null;
                if (ev) {
                    if (typeof ev.type === 'function') t = ev.type();
                    else if (typeof ev.get_event_type === 'function') t = ev.get_event_type();
                    else if (typeof ev.type === 'number') t = ev.type;
                }
                if (t === Clutter.EventType.BUTTON_PRESS || t === Clutter.EventType.BUTTON_RELEASE) {
                    this.#lastActivateInputAt = Date.now();
                    // v0.744: click-activation left this handler. The Clutter
                    // stage only receives events routed to Cinnamon's own
                    // windows (panel, desktop, overview, ghosts): presses
                    // landing on CLIENT windows go straight to those windows
                    // in X and never reach here (root-level core ButtonPress
                    // selection verified empty for them — the exact blind spot
                    // that made click-activation flaky). hyprmon-edge's XI2
                    // raw-button snooper sees every click at the device level
                    // and relays it through hooks/x-clicks; ctx.onXClick (the
                    // ExternalHooks wiring below) is the single activation
                    // source now. This handler keeps only the "real input"
                    // stamp for the hover-vs-activation focus rule.
                    // v0.754: a stage BUTTON_PRESS also arms the tab-switch
                    // window. A menu/taskbar/window-list icon click is a WM-
                    // issued switch with NO modifier key behind it, so the Alt
                    // key stamp alone misses it — but the panel IS a Cinnamon
                    // window, so its press DOES reach this stage handler. The
                    // focus-delta gate in onFocusChanged keeps this from firing
                    // on a same-window click or an engine-issued activation.
                    // A fresh input starts a new switch, so the previous switch
                    // target key is stale and must be cleared (the re-entrancy
                    // guard in #recoverTabSwitchTarget keys off it).
                    if (t === Clutter.EventType.BUTTON_PRESS) {
                        this.#tabSwitchPendingUntil = Date.now() + 600;
                        this.#tabSwitchTargetKey = null;
                    }
                } else if (t === Clutter.EventType.KEY_PRESS || t === Clutter.EventType.KEY_RELEASE) {
                    let m = 0;
                    try {
                        if (Cinnamon.get_event_state) m = Cinnamon.get_event_state(ev);
                        else if (typeof ev.get_modifiers === 'function') m = ev.get_modifiers();
                    } catch (e) { m = 0; }
                    const mod1 = Clutter.ModifierType.MOD1_MASK !== undefined
                        ? Clutter.ModifierType.MOD1_MASK : Clutter.ModifierType.META_1_MASK;
                    if (m & (mod1 | Clutter.ModifierType.CONTROL_MASK)) this.#lastActivateInputAt = Date.now();
                    // v0.753: TAB-SWITCH PENDING. A modifier-held KEY event marks a
                    // keyboard window-switcher (Alt+Tab / Alt+` / Ctrl+Alt+Tab) in
                    // progress. Refresh the ~600ms window on every such key so it
                    // stays open while the user holds Tab; the next focus notify
                    // inside the window is the tab-switch target for target-first
                    // recovery. Alt (MOD1) is the discriminator — plain Ctrl alone
                    // (e.g. Ctrl+arrow text selection) should not arm it, but
                    // Ctrl+Alt switchers carry MOD1 too. A fresh switch input also
                    // clears the stale target key so the re-entrancy guard does not
                    // block a later switch back to the same window.
                    if (m & mod1) {
                        this.#tabSwitchPendingUntil = Date.now() + 600;
                        this.#tabSwitchTargetKey = null;
                    }
                }
            } catch (e) {
                // Never swallow silently again: this exact catch hid the
                // dead handler through two whole releases.
                if (this.#sdBool('debugRetileLog', false)) global.logError(`tile-DBG captured-event boom: ${e}`);
            }
            return false; // never consume
        });

        const grabSignalManager = {
            connect: (target, name, cb) => this.#connect(target, name, cb),
        };
        connectWindowGrabs(grabSignalManager, {
            onResizeBegin: (w) => {
                const k = String(this.#windowKey(w));
                this.#resizingWindowKeys.add(k);
                // v0.766: remember the frame at grab begin so a zero-travel
                // release (a plain click on the resize border) is recognisable.
                try {
                    const fr = w.get_frame_rect();
                    if (fr) this.#resizeBeginRects.set(k, { x: fr.x, y: fr.y, width: fr.width, height: fr.height });
                } catch (e) {}
            },
            onResizeEnd: (w) => {
                const k = String(this.#windowKey(w));
                this.#resizingWindowKeys.delete(k);
                const begin = this.#resizeBeginRects.get(k);
                this.#resizeBeginRects.delete(k);
                const ws = this.#wsIndex(w);
                const mon = this.#monIndex(w);
                let frDbg = null;
                try { frDbg = w.get_frame_rect(); } catch (e) {}
                // v0.766: forensic log — the move path has always logged its
                // grab end; the resize path stayed silent while a width ratchet
                // hid in it (engine.log 12-22 11:18).
                this.#logEv(`resize-end ws=${ws} mon=${mon} key=${k}` +
                    ` begin=${begin ? `${Math.round(begin.x)},${Math.round(begin.y)} ${Math.round(begin.width)}x${Math.round(begin.height)}` : 'null'}` +
                    ` end=${frDbg ? `${Math.round(frDbg.x)},${Math.round(frDbg.y)} ${Math.round(frDbg.width)}x${Math.round(frDbg.height)}` : 'null'}`);
                if (ws === null || mon === null || !this.#isTilingEnabled(ws) || !this.#isScrolling(ws, mon)) return;
                // v0.766: travel guard — the mirror of the move path's
                // "title-bar clicks with no travel settle nothing" rule. A plain
                // click on a window's resize border starts AND ends a RESIZING
                // grab with zero movement; Muffin emits grab-op-end either way.
                // Without this guard the click stamped frame+innerGap as a USER
                // width and the push retile realized it one seam-half wider —
                // a +9px ratchet per click (Nemo 955 -> 1009 in engine.log
                // 12-22 11:18, seven clicks). A vertical-only resize still
                // stamps: the width is unchanged but the gesture was real.
                if (begin && frDbg &&
                    Math.abs(frDbg.width - begin.width) < 4 && Math.abs(frDbg.height - begin.height) < 4) {
                    if (this.#sdBool('debugRetileLog', false))
                        global.log(`tile-DBG resize-end: travel < 4px, no stamp (key=${k})`);
                    return;
                }
                this.#recordWidthOverride(ws, mon, k, w);
                // Settle with the PUSH anchor: the resized window keeps the
                // position the grab left it at; neighbours follow in order.
                this.#retileWorkspaceNow(ws, { forceRecompute: true, pushKey: k });
            },
            onMoveBegin: (w) => {
                const k = String(this.#windowKey(w));
                this.#movingWindowKeys.add(k);
                try {
                    const fr = w.get_frame_rect();
                    if (fr) this.#moveBeginRects.set(k, { x: fr.x, y: fr.y });
                } catch (e) {}
            },
            // The modifier at RELEASE splits the two drag gestures
            // (empirically verified: plain state=16, Super state=80, bit 64).
            //   Super held  = reorder gesture: drop-insert on the neighbour
            //                 under the drop center, then the strip re-snaps.
            //   plain drag  = the strip re-snaps from the drop (no position
            //                 memory — the arrangement is always re-derived).
            // A title-bar click with no travel changes nothing (stray clicks
            // must not reflow the strip).
            onMoveEnd: (w, op, superHeld, evState) => {
                const k = String(this.#windowKey(w));
                this.#movingWindowKeys.delete(k);
                const begin = this.#moveBeginRects.get(k);
                this.#moveBeginRects.delete(k);
                const ws = this.#wsIndex(w);
                const mon = this.#monIndex(w);
                let frDbg = null;
                try { frDbg = w.get_frame_rect(); } catch (e) {}
                this.#logEv(`move-end ws=${ws} mon=${mon} key=${k} super=${!!superHeld}` +
                    ` begin=${begin ? `${Math.round(begin.x)},${Math.round(begin.y)}` : 'null'}` +
                    ` end=${frDbg ? `${Math.round(frDbg.x)},${Math.round(frDbg.y)} ${frDbg.width}x${frDbg.height}` : 'null'}`);
                if (this.#sdBool('debugRetileLog', false)) {
                    global.log(`tile-DBG move-end ws=${ws} mon=${mon} key=${k} super=${!!superHeld} state=${evState}` +
                        ` op=${op} begin=${begin ? `${Math.round(begin.x)},${Math.round(begin.y)}` : 'null'}` +
                        ` end=${frDbg ? `${Math.round(frDbg.x)},${Math.round(frDbg.y)} ${frDbg.width}x${frDbg.height}` : 'null'}`);
                }
                if (ws === null || mon === null || !this.#isTilingEnabled(ws) || !this.#isScrolling(ws, mon)) return;
                if (superHeld) {
                    this.#dropInsertOrder(ws, mon, k, w);
                    this.#retileWorkspaceNow(ws, { forceRecompute: true });
                    return;
                }
                if (begin) {
                    let fr = null;
                    try { fr = w.get_frame_rect(); } catch (e) {}
                    if (fr && Math.abs(fr.x - begin.x) < 4 && Math.abs(fr.y - begin.y) < 4) {
                        if (this.#sdBool('debugRetileLog', false))
                            global.log(`tile-DBG move-end: travel < 4px, no settle (key=${k})`);
                        return;
                    }
                }
                // Only strip candidates settle: a FLOATING window dragged here
                // is not part of the strip and must not trigger a reflow.
                const snap = this.#stripSnapshot(ws, mon);
                if (!snap || snap.stripKeys.indexOf(k) < 0) {
                    if (this.#sdBool('debugRetileLog', false))
                        global.log(`tile-DBG move-end: key=${k} not in strip [${snap ? snap.stripKeys : []}], no settle`);
                    return;
                }
                this.#retileWorkspaceNow(ws, { forceRecompute: true });
            },
        });

        for (const w of wu.listAllMetaWindows()) this.#connectWindowSignals(w);

        this.#hooks = new ExternalHooks(this.#uuid, {
            getSettingsData: () => this.#settings?.settingsData || Object.create(null),
            getStatusSnapshot: () => this.#buildStatusSnapshot(),
            getActiveWorkspaceIndex: () => this.#activeWsIndex(),
            toggleTilingForWorkspace: (ws) => this.#toggleTiling(ws, true),
            toggleGapsForWorkspace: (ws) => this.#toggleGaps(ws, true),
            // v0.751: #hookMonitor like every other monitor-aware action —
            // without it a hotkey press (no monitor field) toggled scrolling on
            // side.monitors["null"], a phantom state no retile ever reads
            // (observed: Super+L "not reliable"; the phantom entry in
            // tiling-state.json was the smoking gun).
            toggleScrollingForWorkspace: (ws, mon) => this.#toggleScrolling(ws, this.#hookMonitor(mon), true),
            retileWorkspace: (ws, force) => this.#retileWorkspaceNow(ws, force ? { forceRecompute: true } : {}),
            revealEdgeOnFocusedMonitor: (ws, mon) => this.#revealEdge(ws, this.#hookMonitor(mon)),
            focusNeighbor: (ws, mon, dir) => this.#focusNeighbor(ws, this.#hookMonitor(mon), dir),
            focusNeighborPointer: (ws, mon, dir) => this.#focusNeighborPointer(ws, this.#hookMonitor(mon), dir),
            focusEdgeMonitor: (monitorX, dir, monitorHint, xt) => this.#focusEdgeMonitor(monitorX, dir, monitorHint, xt),
            // v0.744: the hyprmon-edge XI2 raw-button relay (hooks/x-clicks)
            // — THE click-activation source. Press hit-tests the strip rects,
            // release finishes it (drag vetoes live inside). The press also
            // stamps the activation-input window, same as the stage handler
            // (which stays as an extra stamp source for panel/desktop clicks).
            onXClick: (x, y, button, isPress, clickTime) => {
                if (isPress) {
                    this.#lastActivateInputAt = Date.now();
                    this.#onClickActivate(x, y, button, clickTime);
                } else {
                    this.#finishClickActivation();
                }
            },
            swapNeighbor: (ws, mon, dir) => this.#swapNeighbor(ws, this.#hookMonitor(mon), dir),
            resizeStep: (ws, mon, sign) => this.#resizeStep(ws, this.#hookMonitor(mon), sign),
            openTerminal: () => this.#openTerminal(),
            toggleFloatFocused: () => this.#toggleFloatFocused(),
            defloatAllWindows: () => this.#defloatAllWindows(),
            // v0.773: Super+F — Muffin fullscreen toggle on the focused window.
            toggleFullscreenFocused: () => this.#toggleFullscreenFocused(),
            resetLayout: (ws) => this.#resetLayout(ws),
            // v0.764 (Phase 2): strip-window-list applet — content-gated
            // tile-order mirror + activation by strip key.
            getTileOrderSnapshot: () => this.#buildTileOrderSnapshot(),
            activateWindow: (ws, mon, key) => this.#activateWindowByKey(ws, mon, key),
            dumpGeometry: () => this.#dumpGeometryDebug(),
            dumpGhosts: () => this.#dumpGhostsDebug(),
            dumpStats: () => this.#dumpStats(),
            perfReset: () => this.#perfReset(),
            perfAB: (off) => wu.setPerfAB(!!off),
            showActiveStatusHud: () => this.#notify(`WS ${this.#activeWsIndex() + 1} — ${JSON.stringify(this.#buildStatusSnapshot().active)}`),
            notify: (msg) => this.#notify(msg),
            logCmd: (msg) => this.#logEv(msg),
        });

        this.#ghosts = new GhostPreview();
        this.#ghosts.onActivate = (key) => this.#onGhostActivate(key);

        // v0.717: undo last session's ghosts before any window is planned.
        // Engine-minimized (ghosted) windows stay HIDDEN in Muffin across
        // cinnamon --replace, so the fresh session's first retile sees a
        // REDUCED strip: with one live window park mode makes it full work
        // area width, and when the hidden windows map again that full-width
        // geometry is learned as their realized widths — the whole strip
        // freezes into a full-width stack (observed after restarts). The
        // persisted orderIdent (v0.713) names the strip windows, so restore
        // any minimized window whose identity is in it: it comes back with
        // its pre-minimize geometry and the first plan is full-count.
        this.#restoreStartupGhosts();

        // v0.751: PERSISTENT ENGINE LOG (~/.config/<uuid>/engine.log).
        // Always on, independent of debugRetileLog, size-capped, silent on
        // failure — the trail must exist when the user finally looks for it.
        try {
            this.#engLog = new EngineLog(`${GLib.get_user_config_dir()}/${this.#uuid}/engine.log`);
        } catch (e) { this.#engLog = null; }
        this.#logStartupSummary();

        // Register the optional hotkeys now: bindProperty callbacks fire on
        // settings-file CHANGES only, never on the initial load.
        this.#syncHotkeys();

        // v0.750: the first startup plan must not trust surviving frames —
        // a previous session's arrangement (possibly park clones or a fat
        // strip) would otherwise be locked in by the realized-width promise.
        this.#rebuildWidthsWorkspaces.add(String(this.#activeWsIndex()));
        this.#scheduleRetile(this.#activeWsIndex(), 'startup');
    }

    destroy() {
        this.#destroyed = true;
        this.#activationSequence++;
        this.#logEv('engine-disable');
        if (this.#engLog) { try { this.#engLog.close(); } catch (e) {} this.#engLog = null; }
        for (const [target, id] of this.#connected) {
            try { target.disconnect(id); } catch (e) {}
        }
        this.#connected = [];
        for (const id of Array.from(this.#timers)) this.#cancelTimer(id);
        this.#timerGroups.clear();
        this.#restoringEngineMinimizedKeys.clear();
        this.#minimizingEngineMinimizedKeys.clear();
        this.#restoreFollowupTimers = Object.create(null);
        this.#minimizeFollowupTimers = Object.create(null);
        this.#schedTimers = Object.create(null);
        this.#retileRevisions = Object.create(null);
        if (this.#ghosts) { this.#ghosts.destroyAll(); this.#ghosts = null; }
        this.#engineMinimizedKeys.clear();
        if (this.#hotkeys) { this.#hotkeys.disable(); this.#hotkeys = null; }
        if (this.#hooks) this.#hooks.destroy();
    }

    // ---------------------------------------------------------------- settings

    #sdNum(key, fallback) {
        const v = Number(this.#settings?.settingsData?.[key]?.value);
        return Number.isFinite(v) ? v : fallback;
    }

    #sdBool(key, fallback) {
        const v = this.#settings?.settingsData?.[key]?.value;
        if (typeof v === 'boolean') return v;
        return fallback;
    }

    // (Re)sync the optional hotkey front-end from settings. Runs on every
    // hotkey-related setting change (initial load included). enableHotkeys
    // off leaves the engine keyless (pre-merge behavior) while the file IPC
    // keeps working for external tools.
    #syncHotkeys() {
        if (this.#sdBool('enableHotkeys', true)) {
            if (!this.#hotkeys) {
                this.#hotkeys = new Hotkeys(
                    () => this.#settings?.settingsData || Object.create(null),
                    (action, extra) => {
                        if (!this.#hooks) return;
                        this.#hooks.execute({ action, ...extra });
                    },
                );
            }
            this.#hotkeys.enable();
        } else if (this.#hotkeys) {
            this.#hotkeys.disable();
        }
    }

    #sdStr(key, fallback) {
        const v = String(this.#settings?.settingsData?.[key]?.value ?? fallback ?? '');
        return v.trim();
    }

    #onSettingsChanged(key) {
        this.#logEv(`settings ${key}`);
        if (key === 'forceFloatingRules') this.#compileRules();
        this.#scheduleRetile(this.#activeWsIndex(), `settings:${key}`);
    }

    #compileRules() {
        this.#forcedFloatRules = compileForcedFloatRules(this.#settings?.settingsData?.forceFloatingRules?.value || '');
    }

    // ---------------------------------------------------------------- state

    #wsState(ws, create) {
        if (!this.#state.workspaces || typeof this.#state.workspaces !== 'object')
            this.#state.workspaces = Object.create(null);
        const key = String(ws);
        let wsSt = this.#state.workspaces[key];
        if (!wsSt && create) {
            wsSt = { enabled: this.#sdBool('tilingDefaultEnabled', true), gapsDisabled: false, sides: Object.create(null) };
            wsSt.sides['0'] = { monitors: Object.create(null) };
            this.#state.workspaces[key] = wsSt;
        }
        if (!wsSt) return null;
        if (wsSt.sides === undefined) wsSt.sides = Object.create(null);
        if (!wsSt.sides['0'] || typeof wsSt.sides['0'] !== 'object') wsSt.sides['0'] = { monitors: Object.create(null) };
        return wsSt;
    }

    #monState(ws, mon, create) {
        const wsSt = this.#wsState(ws, create);
        if (!wsSt) return null;
        const side = wsSt.sides['0'];
        if (!side.monitors || typeof side.monitors !== 'object') side.monitors = Object.create(null);
        // v0.751: monitor keys must be finite integers >= 0. Pre-fix dispatches
        // left a phantom "null" entry behind (the Super+L bug); purge it so it
        // can neither shadow real state nor linger in the state file.
        for (const mk of Object.keys(side.monitors)) {
            const n = Number(mk);
            if (!Number.isInteger(n) || n < 0) delete side.monitors[mk];
        }
        let monSt = side.monitors[String(mon)];
        if (!monSt && create) {
            monSt = { scrolling: this.#sdBool('scrollingDefaultEnabled', true), widths: Object.create(null), autoWidths: [], order: null, orderIdent: null, settledOrder: null };
            side.monitors[String(mon)] = monSt;
        }
        if (monSt) {
            if (monSt.scrolling === undefined) monSt.scrolling = this.#sdBool('scrollingDefaultEnabled', true);
            if (!monSt.widths || typeof monSt.widths !== 'object') monSt.widths = Object.create(null);
            // v0.750: WIDTH PROVENANCE. st.widths mixes user resizes (sacred)
            // with engine stamps — the v0.739 park stamp and reveal yields.
            // autoWidths records the keys whose override is an ENGINE stamp
            // snapshotting a past arrangement; a membership change prunes
            // those so stale sizes never fatten the strip (the 4-window
            // "goes wild"). Entries predating this field are unknown origin:
            // treated as USER widths (conservative — reset-layout clears all).
            if (!Array.isArray(monSt.autoWidths)) monSt.autoWidths = [];
            else monSt.autoWidths = monSt.autoWidths.filter(k => typeof k === 'string' && k);
            if (monSt.order === undefined) monSt.order = null;
            else if (!Array.isArray(monSt.order)) monSt.order = null;
            else monSt.order = monSt.order.filter(k => typeof k === 'string' && k);
            // v0.713: the strip order persisted under pid+WM_CLASS identity.
            // Unlike stable-sequence keys these survive a cinnamon --replace,
            // so the strip order itself (not the physical rects, which park
            // stale and lie) is what resumes across restarts. Deliberately
            // NOT cleared at startup (that is the point); reset-layout clears.
            if (monSt.orderIdent === undefined) monSt.orderIdent = null;
            else if (!Array.isArray(monSt.orderIdent)) monSt.orderIdent = null;
            else monSt.orderIdent = monSt.orderIdent.filter(k => typeof k === 'string' && k);
            // v0.753: the LAST SETTLED strip order (raw stable-sequence keys),
            // persisted per monitor. Unlike orderIdent these keys are reassigned
            // each restart, so this is a within-session stability source and a
            // debugging snapshot — NOT a cross-restart resume (reset clears it).
            if (monSt.settledOrder === undefined) monSt.settledOrder = null;
            else if (!Array.isArray(monSt.settledOrder)) monSt.settledOrder = null;
            else monSt.settledOrder = monSt.settledOrder.filter(k => typeof k === 'string' && k);
            // Memory mode was removed from the product: an older state file
            // may still carry coords/pin tables — retire them on access so
            // they can never steer a layout again.
            delete monSt.coords;
            delete monSt.pin;
        }
        return monSt || null;
    }

    #save(reason) {
        this.#stateIO.saveState(this.#state);
    }

    // v0.753: persist the LAST SETTLED strip order (raw stable-sequence keys)
    // per monitor, so it is readable in tiling-state.json for debugging and can
    // serve as the stable-slot-order source. Unlike orderIdent these keys are
    // reassigned each restart, so this is a within-session source + debug
    // snapshot, never a cross-restart resume (reset clears it). Saved only when
    // the order actually changed to avoid churning the state file.
    #persistSettledOrder(ws, mon, keysInOrder) {
        const monSt = this.#monState(ws, mon, true);
        if (!monSt) return;
        const next = Array.isArray(keysInOrder) ? keysInOrder.map(String) : [];
        const prev = Array.isArray(monSt.settledOrder) ? monSt.settledOrder : [];
        if (JSON.stringify(next) === JSON.stringify(prev)) return;
        monSt.settledOrder = next;
        this.#save('settled-order');
    }

    // ---------------------------------------------------------------- helpers

    #windowKey(w) {
        try {
            const s = w.get_stable_sequence ? w.get_stable_sequence() : 0;
            if (s) return String(s);
        } catch (e) {}
        if (!this.#winIdByMeta.has(w)) this.#winIdByMeta.set(w, this.#nextWinId++);
        return String(this.#winIdByMeta.get(w));
    }

    // v0.713: cross-WM-restart window identity. Muffin 6.6 exposes no X window
    // id (no MetaWindowX11; get_id() is the Clutter actor id, reassigned every
    // session), but the apps keep running across cinnamon --replace, so
    // pid + WM_CLASS is stable and unique per app. Used only to persist the
    // strip order.
    #windowIdent(w) {
        try {
            const pid = w.get_client_pid ? w.get_client_pid() : 0;
            const cls = w.get_wm_class ? (w.get_wm_class() || '') : '';
            if (!pid || !cls) return null;
            return pid + ':' + cls;
        } catch (e) { return null; }
    }

    // v0.765: identity carryover on window recreation (app restart or an
    // X11 window recreated under a new MetaWindow/stable sequence). The new
    // window's pid and slot key are both fresh, so without this it merged
    // into the strip TAIL by x-rank with default widths — a restarted
    // Telegram "swapped the order and went 1:1" while the arrangement was
    // intact. Two halves:
    //  - #rememberDepartedIdentity (unmanaged handler) parks the departing
    //    identity together with its width and its slot indices;
    //  - #inheritDepartedIdentity (window-created handler) moves the width
    //    onto the newborn and reclaims the slot in the persisted orders.
    // The ORDER rank additionally gets a derivation-level safety net: the
    // class alias in #stripSnapshot. Note the unmanaged cleanup is SKIPPED
    // when Muffin has already detached the window (ws=null — the app-
    // restart case; that is how widths/6 survived the observed incident),
    // so both sides scan the state tables as a fallback.
    #rememberDepartedIdentity(w, key) {
        try {
            const cls = (w.get_wm_class && w.get_wm_class()) || '';
            if (!cls) return;
            const ws = this.#wsIndex(w);
            const mon = ws === null ? null : this.#monIndex(w);
            let width = null;
            let autoWidth = false;
            let settledIndex = -1;
            let orderIndex = -1;
            const targets = [];
            if (ws !== null && mon !== null) {
                const st = this.#monState(ws, mon, false);
                if (st) targets.push(st);
            } else {
                // Detached window: find its arrangement wherever it lives.
                for (const wsKey of Object.keys(this.#state.workspaces || {})) {
                    const wsSt = this.#state.workspaces[wsKey];
                    const side = wsSt && wsSt.sides && wsSt.sides['0'];
                    const monitors = side && side.monitors;
                    if (!monitors) continue;
                    for (const mk of Object.keys(monitors)) targets.push(monitors[mk]);
                }
            }
            for (const st of targets) {
                if (!st) continue;
                if (width === null && st.widths && typeof st.widths[key] === 'number')
                    width = st.widths[key];
                if (!autoWidth && Array.isArray(st.autoWidths) && st.autoWidths.indexOf(key) >= 0)
                    autoWidth = true;
                if (settledIndex < 0 && Array.isArray(st.settledOrder))
                    settledIndex = st.settledOrder.indexOf(key);
                if (orderIndex < 0 && Array.isArray(st.order))
                    orderIndex = st.order.indexOf(key);
            }
            this.#departedWindows.set(key, {
                key, cls, ident: this.#windowIdent(w),
                width, autoWidth, settledIndex, orderIndex, ts: Date.now(),
            });
            // Bound the registry: keep the most recent departures only.
            while (this.#departedWindows.size > 32) {
                let oldest = null;
                for (const d of this.#departedWindows.values()) {
                    if (!oldest || d.ts < oldest.ts) oldest = d;
                }
                if (!oldest) break;
                this.#departedWindows.delete(oldest.key);
            }
        } catch (e) {}
    }

    #inheritDepartedIdentity(window) {
        if (!this.#departedWindows.size) return;
        try {
            const now = Date.now();
            for (const [k, d] of this.#departedWindows) {
                if (!d || now - d.ts > 15000) this.#departedWindows.delete(k);
            }
            if (!this.#departedWindows.size) return;
            const cls = (window.get_wm_class && window.get_wm_class()) || '';
            if (!cls) return;
            const pid = (window.get_client_pid && window.get_client_pid()) || 0;
            const ident = pid ? pid + ':' + cls : null;
            const ws = this.#wsIndex(window);
            if (ws === null) return;
            const mon = this.#monIndex(window);
            // Donor: exact identity first (pid reuse), else the ONLY
            // departure of the same class (single-instance app restart).
            let donor = null;
            if (ident) {
                for (const d of this.#departedWindows.values()) {
                    if (d.ident === ident) { donor = d; break; }
                }
            }
            if (!donor) {
                const cands = [];
                for (const d of this.#departedWindows.values()) {
                    if (d.cls === cls) cands.push(d);
                }
                if (cands.length === 1) donor = cands[0];
            }
            if (!donor) return;
            const st = this.#monState(ws, mon, true);
            const newKey = String(this.#windowKey(window));
            // 1) Explicit width: the parked value, else the entry still
            //    sitting under the departed key (ws=null unmanage skipped
            //    the cleanup). MOVE it — the old key can never come back,
            //    and a leftover entry would shadow nothing but still churn
            //    the state file.
            let srcSt = null;
            let scanned = null;
            for (const wsKey of Object.keys(this.#state.workspaces || {})) {
                const wsSt = this.#state.workspaces[wsKey];
                const side = wsSt && wsSt.sides && wsSt.sides['0'];
                const monitors = side && side.monitors;
                if (!monitors) continue;
                for (const mk of Object.keys(monitors)) {
                    const other = monitors[mk];
                    if (other && other.widths && typeof other.widths[donor.key] === 'number') {
                        scanned = other.widths[donor.key];
                        srcSt = other;
                    }
                }
            }
            const width = typeof donor.width === 'number' ? donor.width : scanned;
            if (typeof width === 'number' && width > 0 && st && st.widths
                && st.widths[newKey] === undefined) {
                st.widths[newKey] = width;
            }
            if (srcSt) delete srcSt.widths[donor.key];
            // Provenance: an ENGINE (auto) stamp stays soft — #reconcile-
            // AutoWidths may re-truth it from the newborn's own frame — a
            // USER resize stays authoritative. Only the same-state case is
            // migrated (the cross-monitor rarity keeps the explicit class).
            if (donor.autoWidth && st && Array.isArray(st.autoWidths) && srcSt === st) {
                const di = st.autoWidths.indexOf(donor.key);
                if (di >= 0) st.autoWidths[di] = newKey;
                else if (st.autoWidths.indexOf(newKey) < 0) st.autoWidths.push(newKey);
            }
            // 2) Rank: the newborn reclaims the departed slot in the
            //    persisted orders. The departed key may still BE there
            //    (created processed before any retile) or may already have
            //    been rewritten by an intermediate retile that ran while
            //    only the survivors remained (the observed restart
            //    sequence: unmanage -> retile -> create) — insert at the
            //    parked index. An explicit user order (st.order) is only
            //    edited when the departed key is literally still in it.
            if (st) {
                if (Array.isArray(st.settledOrder)) {
                    const at = st.settledOrder.indexOf(donor.key);
                    if (at >= 0) st.settledOrder[at] = newKey;
                    else if (st.settledOrder.indexOf(newKey) < 0) {
                        const pos = Math.max(0, Math.min(donor.settledIndex, st.settledOrder.length));
                        st.settledOrder.splice(pos, 0, newKey);
                    }
                }
                if (Array.isArray(st.order) && st.order.indexOf(donor.key) >= 0) {
                    st.order[st.order.indexOf(donor.key)] = newKey;
                }
                this.#save('identity-carryover');
            }
            this.#departedWindows.delete(donor.key);
            this.#logEv(`identity-carryover key=${newKey} donor=${donor.key} cls=${cls}`);
        } catch (e) {}
    }

    #wsIndex(w) {
        try {
            const ws = w.get_workspace();
            // Muffin exposes the workspace index as a method (ws.index()); Shell-style
            // property access returned null here, which silently killed activation.
            if (!ws) return null;
            if (typeof ws.index === 'function') return ws.index();
            if (Number.isFinite(ws.index)) return ws.index;
            const wm = global.workspace_manager;
            if (wm && typeof wm.get_workspace_index === 'function') return wm.get_workspace_index(ws);
            return null;
        } catch (e) { return null; }
    }

    #monIndex(w) {
        return this.#monitorOfWindow(w);
    }

    // Cross-monitor landing. At grab-op-end Muffin has NOT yet re-assigned the
    // window's monitor (that happens in done_move, after the release event), so
    // get_monitor() is stale and a plain retile snaps the window back into the
    // ORIGINAL monitor's strip. The rule is the user's: the window belongs to
    // the monitor it landed cleanly on — the monitor holding MOST of its area
    // at the moment of release. Only a strict majority counts; an even
    // straddle keeps Muffin's assignment.
    #monitorOfWindow(w) {
        if (!w) return null;
        try {
            const fr = w.get_frame_rect();
            if (!fr) return w.get_monitor();
            const n = global.display.get_n_monitors();
            let best = -1;
            let bestArea = 0;
            const total = Math.max(1, fr.width * fr.height);
            for (let i = 0; i < n; i++) {
                const g = global.display.get_monitor_geometry(i);
                if (!g) continue;
                const ox = Math.max(0, Math.min(fr.x + fr.width, g.x + g.width) - Math.max(fr.x, g.x));
                const oy = Math.max(0, Math.min(fr.y + fr.height, g.y + g.height) - Math.max(fr.y, g.y));
                const a = ox * oy;
                if (a > bestArea) { bestArea = a; best = i; }
            }
            if (best >= 0 && bestArea > total / 2) return best;
            return w.get_monitor();
        } catch (e) {
            try { return w.get_monitor(); } catch (e2) { return null; }
        }
    }

    #activeWsIndex() {
        try { return global.workspace_manager.get_active_workspace_index(); } catch (e) { return 0; }
    }

    // Muffin's focus lookup: MetaDisplay.get_focus_window(). MetaWorkspace has no
    // get_focus_window() in Muffin, so the Shell-style call returned null here and
    // activation never reached the focus rule — the engine looked frozen.
    #focusWindow() {
        try {
            if (global.display && typeof global.display.get_focus_window === 'function') {
                return global.display.get_focus_window();
            }
        } catch (e) {}
        try {
            if (global.display && global.display.focus_window) return global.display.focus_window;
        } catch (e) {}
        try {
            const ws = global.workspace_manager.get_active_workspace();
            return ws ? ws.get_focus_window() : null;
        } catch (e) { return null; }
    }

    // v0.728: does THIS focus change look like a deliberate activation?
    // True for: a focus change inside/right after real input (a live Clutter
    // button/key event, or one within 400ms — covers Muffin focusing after
    // the release), and Alt/Ctrl-driven focus (Alt+Tab) while a key event is
    // current. Pointer-motion (hover) focus in focus-follows-mouse mode has
    // no event context and no recent press -> hover, no engine activation.
    #activationIsIntentional() {
        if (Date.now() - this.#lastActivateInputAt < 400) return true;
        try {
            const ev = Clutter.get_current_event ? Clutter.get_current_event() : null;
            if (ev) {
                // v0.732: Muffin Clutter reads type via type() and modifiers
                // via Cinnamon.get_event_state — get_event_type/get_modifiers
                // do not exist (this branch silently never matched before).
                let t = null;
                if (typeof ev.type === 'function') t = ev.type();
                else if (typeof ev.get_event_type === 'function') t = ev.get_event_type();
                else if (typeof ev.type === 'number') t = ev.type;
                if (t === Clutter.EventType.KEY_PRESS || t === Clutter.EventType.KEY_RELEASE) return true;
                let m = 0;
                try {
                    if (Cinnamon.get_event_state) m = Cinnamon.get_event_state(ev);
                    else if (typeof ev.get_modifiers === 'function') m = ev.get_modifiers();
                } catch (e) { m = 0; }
                const mod1 = Clutter.ModifierType.MOD1_MASK !== undefined
                    ? Clutter.ModifierType.MOD1_MASK : Clutter.ModifierType.META_1_MASK;
                if (m & (mod1 | Clutter.ModifierType.CONTROL_MASK)) return true;
            }
        } catch (e) {}
        return false;
    }

    #setActivationTarget(key) {
        this.#activationTargetKey = String(key);
        this.#activationTargetUntil = Date.now() + 1500;
        if (this.#sdBool('debugRetileLog', false)) {
            global.log(`tile-DBG activate-target key=${this.#activationTargetKey}`);
        }
    }

    // v0.728b: an ENGINE-issued activation (hotkey focus-neighbor, ghost click,
    // edge-monitor jump) must count as intentional. Muffin applies activate()
    // asynchronously, so the focus notify that follows arrives with no Clutter
    // event in scope and no button press behind it — the hover gate would eat
    // the focus rule (observed: Super+Alt+Right to Brave logged hover-focus and
    // never snapped it to the edge). Stamp the input clock and stand the target
    // in; call this everywhere the engine activates a window.
    #markEngineActivation(key, newActivation = true) {
        // Delayed restore callbacks reaffirm the SAME intent; only a new user
        // activation advances the sequence and invalidates older callbacks.
        if (newActivation) {
            this.#activationSequence++;
            // A new target also supersedes any pointer follow-through queued
            // for the previous target. The callbacks themselves are owned so
            // reset/destroy can cancel them even before they fire.
            this.#cancelTimerGroup('activation');
            this.#cancelTimerGroup('pointer');
            // A restore probe belongs to the previous user intent. If it fires
            // after a newer activation it could retile/reveal the old window
            // and steal the pan back; reset already cancels these as well.
            this.#cancelEngineMinRechecks();
        }
        this.#lastActivateInputAt = Date.now();
        this.#setActivationTarget(key);
    }

    #clearActivationTarget() {
        this.#activationTargetKey = null;
        this.#activationTargetUntil = 0;
    }

    #activeTargetKey() {
        if (this.#activationTargetKey && Date.now() < this.#activationTargetUntil)
            return this.#activationTargetKey;
        if (this.#activationTargetKey) this.#clearActivationTarget();
        return null;
    }

    #hookMonitor(mon) {
        // Number(null) is 0, so a null/absent monitor must be excluded from
        // the finite check — otherwise every monitor-less hotkey command
        // silently resolves to monitor 0 and the focus-based fallback below
        // is dead code (focus-neighbor etc. no-op on any other monitor).
        if (mon !== null && mon !== undefined && Number.isFinite(Number(mon))) return Math.floor(Number(mon));
        const fw = this.#focusWindow();
        const m = fw ? this.#monIndex(fw) : null;
        return (m === null) ? 0 : m;
    }

    #logEv(msg) {
        // Persistent engine log (file-log.js). Never throws into the retile path.
        if (!this.#engLog) return;
        try { this.#engLog.line(msg); } catch (e) {}
    }

    #logStartupSummary() {
        const parts = [];
        try {
            for (const wk of Object.keys(this.#state.workspaces || {})) {
                const w = this.#state.workspaces[wk];
                const mons = (w && w.sides && w.sides['0'] && w.sides['0'].monitors) || {};
                for (const mk of Object.keys(mons)) {
                    const m = mons[mk] || {};
                    parts.push(`ws${wk}mon${mk}:til=${w.enabled !== false} scroll=${m.scrolling !== false}` +
                        ` w=${Object.keys(m.widths || {}).length} auto=${(m.autoWidths || []).length}`);
                }
            }
        } catch (e) {}
        this.#logEv(`engine-enable ${parts.join(' | ') || 'fresh-state'}`);
    }

    #windowByKey(ws, key) {        for (const w of wu.listAllMetaWindows()) {
            if (String(this.#windowKey(w)) === String(key) && this.#wsIndex(w) === ws) return w;
        }
        return null;
    }

    #isUserFloating(w) {
        const wf = this.#state.windowFlags[String(this.#windowKey(w))];
        return !!(wf && wf.floating);
    }

    #matchesRule(w) {
        if (!this.#forcedFloatRules || !this.#forcedFloatRules.length) return false;
        let cls = '';
        let title = '';
        try {
            cls = w.get_wm_class ? String(w.get_wm_class() || '') : '';
            title = w.get_title ? String(w.get_title() || '') : '';
        } catch (e) {}
        for (const r of this.#forcedFloatRules) {
            if (r.kind === 'class' && r.re.test(cls)) return true;
            if (r.kind === 'title' && r.re.test(title)) return true;
            if (r.kind === 'any' && (r.re.test(cls) || r.re.test(title))) return true;
        }
        return false;
    }

    #isTilingEnabled(ws) {
        const wsSt = this.#wsState(ws, false);
        if (!wsSt) return this.#sdBool('tilingDefaultEnabled', true);
        return typeof wsSt.enabled === 'boolean' ? wsSt.enabled : this.#sdBool('tilingDefaultEnabled', true);
    }

    #isGapsDisabled(ws) {
        const wsSt = this.#wsState(ws, false);
        return !!(wsSt && wsSt.gapsDisabled);
    }

    #isScrolling(ws, mon) {
        const st = this.#monState(ws, mon, false);
        return st ? !!st.scrolling : this.#sdBool('scrollingDefaultEnabled', true);
    }

    #effectiveGaps(ws) {
        if (this.#isGapsDisabled(ws)) return { innerGap: 0, outerGap: 0 };
        return {
            innerGap: Math.max(0, Math.floor(this.#sdNum('innerGap', 18))),
            outerGap: Math.max(0, Math.floor(this.#sdNum('outerGap', 0))),
        };
    }

    #getScrollingColumns() {
        return Math.max(1, Math.min(8, Math.floor(this.#sdNum('scrollingVisibleColumns', 2))));
    }

    #getMinTileSizePx() {
        return Math.max(40, Math.floor(this.#sdNum('minTileSizePx', 120)));
    }

    #monitorBounds(mon) {
        const g = global.display.get_monitor_geometry(mon);
        return g ? { x: g.x, y: g.y, width: g.width, height: g.height, right: g.x + g.width, bottom: g.y + g.height } : null;
    }

    // v0.745: the live monitor list (all geometries) — the planner park-
    // collapse mirrors #slotLiveHangable with it, so a crossing slot only
    // survives as a live hang in the plan when the engine really will hang
    // it, and a ghost lane never dangles off a monitor.
    #monitorGeometries() {
        const out = [];
        try {
            const n = global.display.get_n_monitors();
            for (let i = 0; i < n; i++) {
                const g = global.display.get_monitor_geometry(i);
                if (g) out.push({ x: g.x, y: g.y, width: g.width, height: g.height });
            }
        } catch (e) {}
        return out;
    }

    // X screen bounds = union of all monitor geometries (the pane slack lives
    // between the cut edge and the real screen edge, not the inset work area).
    #screenBounds() {
        const n = global.display.get_n_monitors();
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (let i = 0; i < n; i++) {
            const g = global.display.get_monitor_geometry(i);
            if (!g) continue;
            x0 = Math.min(x0, g.x); y0 = Math.min(y0, g.y);
            x1 = Math.max(x1, g.x + g.width); y1 = Math.max(y1, g.y + g.height);
        }
        if (x0 === Infinity) return null;
        return { x: x0, y: y0, width: x1 - x0, height: y1 - y0, right: x1, bottom: y1 };
    }

    // Protrusion is only safe on sides without a neighboring monitor — a
    // window placed over another monitor's area gets reassigned by Muffin.
    #overflowSides(mon) {
        const sides = { parkLeft: true, parkRight: true };
        try {
            const n = global.display.get_n_monitors();
            if (!Number.isFinite(n) || n <= 0) return sides;
            if (n === 1) { sides.parkLeft = false; sides.parkRight = false; return sides; }
            const g = global.display.get_monitor_geometry(mon);
            if (!g) return sides;
            for (let i = 0; i < n; i++) {
                if (i === mon) continue;
                const o = global.display.get_monitor_geometry(i);
                if (!o) continue;
                const yOverlap = Math.min(g.y + g.height, o.y + o.height) - Math.max(g.y, o.y);
                if (yOverlap <= 0) continue;
                const eps = 2;
                if (Math.abs((o.x + o.width) - g.x) <= eps) sides.parkLeft = true;
                else if (Math.abs(o.x - (g.x + g.width)) <= eps) sides.parkRight = true;
            }
        } catch (e) {}
        return sides;
    }

    // Strip membership: live candidates, in the persisted order when one
    // exists, otherwise the stable (stable-sequence) order with new windows
    // appended.
    #stripSnapshot(ws, mon) {
        const monSt = this.#monState(ws, mon, false);
        const eg = this.#effectiveGaps(ws);
        const usableArea = wu.getUsableScreenArea(mon);
        const workArea = wu.applyOuterGapToArea(usableArea, eg.outerGap);
        // v0.769: the canonical scrolling band honors outerGap vertically —
        // it used to run on the usable area directly, which made outerGap
        // dead for normal retiles. v0.770: horizontally the band is FLUSH
        // with the monitor (panel-excluded usable x/width, NOT gap-inset):
        // the outer-edge slivers — and the window edges they mark — sit on
        // the physical monitor edges (x=0 / monitor seam / x=width) and the
        // band extends into the outerGap margin. Top/bottom keep the gap
        // inset (y/height from the gap-applied area). The band keeps its own
        // field for snap-API compatibility; the legacy planner still runs on
        // the gap-applied workArea.
        const bandWorkArea = usableArea ? {
            x: usableArea.x,
            y: workArea ? workArea.y : usableArea.y,
            width: usableArea.width,
            height: workArea ? workArea.height : usableArea.height,
        } : workArea;
        if (!workArea || workArea.width < 50 || workArea.height < 50) return null;

        // Membership by the landing rule, not by Muffin's stored assignment
        // (which is stale until done_move runs after the release). Engine-
        // minimized windows STAY in the strip (their ghost marks the slot);
        // user-minimized windows drop out until restored.
        let wins = (wu.listAllMetaWindows() || []).filter(w => {
            if (!wu.isWindowTileableExcludingMinimized(w)) return false;
            const key = String(this.#windowKey(w));
            if (wu.isMinimized(w) && !this.#engineMinimizedKeys.has(key)
                && !this.#restoringEngineMinimizedKeys.has(key)) return false;
            return this.#wsIndex(w) === ws;
        });
        wins = wins.filter(w => !this.#isUserFloating(w) && !this.#matchesRule(w) && this.#monitorOfWindow(w) === mon);
        if (!wins.length) return null;

        // No explicit strip order (the session reset clears it on every restart):
        // recover the user's arrangement from physical x positions, which DO
        // survive a cinnamon --replace. Sorting by stable-sequence keys is
        // arbitrary — the keys are reassigned each restart — so a restored window
        // used to land mid-strip instead of back in its arranged slot. The
        // comparator is pure (scrolling-layout.compareWindowsByPosition) so it is
        // covered by regression tests.
        wins.sort((a, b) => {
            let ra = null;
            let rb = null;
            try { ra = a.get_frame_rect(); } catch (e) {}
            try { rb = b.get_frame_rect(); } catch (e) {}
            return compareWindowsByPosition(
                { rect: ra, key: this.#windowKey(a) },
                { rect: rb, key: this.#windowKey(b) });
        });
        const winKeys = wins.map(w => String(this.#windowKey(w)));

        // v0.765: identity carryover safety net (derivation level). A
        // recreated window's ident carries a fresh pid, so it matches
        // nothing in the persisted orderIdent — without an alias it merged
        // in at the strip TAIL by x-rank. When the persisted identities
        // name exactly ONE window of the newcomer's class, alias onto it
        // so the newcomer is ranked at the departed slot. (The primary
        // carryover is #inheritDepartedIdentity at window-created time;
        // this net covers the orderIdent tier after a reset clears
        // settledOrder.) Ambiguous classes (two instances persisted) fall
        // back to the x-rank merge — safer than guessing a slot.
        const identAlias = Object.create(null);
        if (monSt && Array.isArray(monSt.orderIdent) && monSt.orderIdent.length) {
            const classIdents = Object.create(null);
            for (const idt of monSt.orderIdent) {
                const c = idt.indexOf(':');
                if (c <= 0) continue;
                const cls = idt.slice(c + 1);
                if (!classIdents[cls]) classIdents[cls] = [];
                classIdents[cls].push(idt);
            }
            for (const w of wins) {
                const idt = this.#windowIdent(w);
                if (!idt || monSt.orderIdent.indexOf(idt) >= 0) continue;
                const c = idt.indexOf(':');
                if (c <= 0) continue;
                const list = classIdents[idt.slice(c + 1)];
                if (list && list.length === 1) identAlias[idt] = list[0];
            }
        }

        // v0.712/0.713: a returning window (one that briefly left the strip
        // and came back — a ghost-click restore unmaps it for a moment, an X
        // orphan restores a beat late) must NOT be appended at the END of the
        // preserved order: the neighbour would jump to the far end (observed:
        // Nemo's ghost click turned [Nemo, Terminal, Brave] into [Terminal,
        // Brave, Nemo]). Rank returning keys by the persisted identity order
        // when available (physical rects park stale and lie about position),
        // falling back to their physical x-rank among the preserved ones.
        const identRank = Object.create(null);
        if (monSt && Array.isArray(monSt.orderIdent) && monSt.orderIdent.length) {
            const queues = Object.create(null);
            for (const w of wins) { // wins are x-sorted just above
                const idt = this.#windowIdent(w);
                const k = String(this.#windowKey(w));
                if (!idt) continue;
                const qid = identAlias[idt] || idt;
                if (!queues[qid]) queues[qid] = [];
                queues[qid].push(k);
            }
            let rk = 0;
            for (const idt of monSt.orderIdent) {
                const q = queues[idt];
                if (!q) continue;
                while (q.length) { identRank[q.shift()] = rk; rk++; }
            }
        }
        const mergeReturning = (base, rest) => {
            for (const k of rest) {
                const xi = winKeys.indexOf(k);
                let pos = base.length;
                const rk = identRank[k];
                if (rk !== undefined) {
                    for (let i = 0; i < base.length; i++) {
                        const bk = identRank[base[i]];
                        if (bk !== undefined && bk > rk) { pos = i; break; }
                    }
                } else {
                    for (let i = 0; i < base.length; i++) {
                        if (winKeys.indexOf(base[i]) > xi) { pos = i; break; }
                    }
                }
                base.splice(pos, 0, k);
            }
            return base;
        };

        let stripKeys = winKeys.slice();
        if (monSt && Array.isArray(monSt.order) && monSt.order.length) {
            // Explicit drop-insert reorder — a deliberate user act, wins over everything.
            const have = new Set(winKeys);
            const ordered = monSt.order.filter(k => have.has(k));
            const rest = winKeys.filter(k => ordered.indexOf(k) < 0);
            stripKeys = mergeReturning(ordered, rest);
        } else if (monSt && Array.isArray(monSt.settledOrder) && monSt.settledOrder.length) {
            // v0.753: STABLE SLOT ORDER. Sort by the LAST SETTLED order, not the
            // live frame rects. A focus-snap pan moves the rects mid-flight; the
            // old live x-sort read those transient positions and flipped the order
            // (observed during Alt+Tab: [6,3,5,7] -> [6,3,7,5] -> [3,6,7,5] ->
            // [3,6,5,7], and a window stranding at 554px wide on the OC slot). The
            // settled order is the arrangement the strip last landed in and does
            // not change during a pan, so a transient pan cannot flip it. New or
            // returning windows absent from the settled order merge in by
            // identity/x-rank via mergeReturning; if the settled order is fully
            // stale (no keys match current membership) we fall back to the live
            // x-sort default above.
            const have = new Set(winKeys);
            const ordered = monSt.settledOrder.filter(k => have.has(k));
            const rest = winKeys.filter(k => ordered.indexOf(k) < 0);
            if (ordered.length) stripKeys = mergeReturning(ordered, rest);
        } else if (monSt && Array.isArray(monSt.orderIdent) && monSt.orderIdent.length) {
            // v0.763: IDENTITY-ORDER FALLBACK (D5). Reset clears settledOrder
            // but preserves orderIdent; without this tier the strip fell
            // through to the live x-sort, which reads the frames still on
            // screen at reset time — and those are PARKED frames: a pan
            // leaves them anywhere, so the x-sort read a lie, flipped the
            // strip, and the flip then overwrote orderIdent itself (the
            // persist block below only guards pure SHRINKS). Rank the
            // current windows by the persisted identity order instead — it
            // survives resets and restarts and never lies about position.
            // Brand-new windows (no identity in orderIdent yet) merge in by
            // x-rank via mergeReturning.
            const queues = Object.create(null);
            for (const w of wins) { // wins are x-sorted just above
                const idt = this.#windowIdent(w);
                if (!idt) continue;
                const k = String(this.#windowKey(w));
                const qid = identAlias[idt] || idt;
                if (!queues[qid]) queues[qid] = [];
                queues[qid].push(k);
            }
            const ordered = [];
            for (const idt of monSt.orderIdent) {
                const q = queues[idt];
                if (!q) continue;
                while (q.length) ordered.push(q.shift());
            }
            const rest = winKeys.filter(k => ordered.indexOf(k) < 0);
            if (ordered.length) stripKeys = mergeReturning(ordered, rest);
        }
        // No explicit order, no usable settled order and no identity order ->
        // live x-sort (the default stripKeys above). Only a genuinely fresh
        // strip (no orderIdent yet) reaches here; reset-layout preserves
        // orderIdent, so a reset re-derives by identity rank, never by
        // parked-frame x pixels.

        // v0.713: persist the (final) strip order under pid+WM_CLASS identity
        // so it resumes across WM restarts; save only when it changed. A pure
        // SHRINK (every current id in the same relative order, just fewer —
        // one window briefly unmapped during a ghost restore, or an orphan
        // X window restored a beat after startup) must NOT clobber the saved
        // order: the missing window would lose its slot and rejoin by x-rank
        // against stale rects (observed: Brave missing from the first two
        // snapshots rewrote [Nemo, Terminal, Brave] into [Nemo, Terminal],
        // then into [Brave, Nemo, Terminal]). Stale entries are harmless on
        // resume (they simply match no window). Permutations (drop-insert)
        // and new windows still overwrite.
        if (monSt) {
            const identOrder = [];
            let ok = stripKeys.length > 0;
            for (const k of stripKeys) {
                let idt = null;
                for (const w of wins) {
                    if (String(this.#windowKey(w)) === k) { idt = this.#windowIdent(w); break; }
                }
                if (!idt) { ok = false; break; }
                identOrder.push(idt);
            }
            const prevIdent = monSt.orderIdent || [];
            let isShrink = false;
            if (ok && identOrder.length < prevIdent.length) {
                let i = 0;
                for (const x of prevIdent) {
                    if (i < identOrder.length && identOrder[i] === x) i++;
                }
                isShrink = i === identOrder.length;
            }
            if (ok && !isShrink && JSON.stringify(identOrder) !== JSON.stringify(prevIdent)) {
                monSt.orderIdent = identOrder;
                this.#save('strip-order-ident');
            }
        }

        const realizedByKey = Object.create(null);
        for (const w of wins) {
            const r = w.get_frame_rect();
            realizedByKey[String(this.#windowKey(w))] = { x: r.x, y: r.y, width: r.width, height: r.height };
        }

        const fw = this.#focusWindow();
        let focusIndex = null;
        if (fw && this.#wsIndex(fw) === ws && this.#monIndex(fw) === mon) {
            focusIndex = stripKeys.indexOf(String(this.#windowKey(fw)));
            if (focusIndex < 0) focusIndex = null;
        }
        // v0.728: transitional focus (the activation's window is not focused
        // YET — unminimize is async): the activation target stands in as the
        // effective focus so an intermediate retile cannot park + re-ghost
        // the window the user just activated. An explicit target must win over
        // Muffin's still-stale non-null focus too: a click can mark window B
        // while the compositor still reports window A as focused.
        const tgt = this.#activeTargetKey();
        if (tgt) {
            const ti = stripKeys.indexOf(tgt);
            if (ti >= 0) focusIndex = ti;
        }

        const winByKey = Object.create(null);
        for (const w of wins) winByKey[String(this.#windowKey(w))] = w;

        return {
            ws, mon, wins, winByKey,
            monSt, workArea, bandWorkArea, innerGap: eg.innerGap,
            monitor: this.#monitorBounds(mon),
            stripKeys, winKeys, realizedByKey, focusIndex,
            widthOverrides: (monSt && monSt.widths) || null,
            // v0.759: provenance split — the engine-stamped (auto) widths are
            // SOFT planner input: in plain overflow / snap the planner treats
            // them as unfixed and lets them absorb the budget leftover instead
            // of freezing edge gaps into the strip. User pins (widths without
            // auto membership) and realized frames stay FIXED.
            softWidthKeys: (monSt && Array.isArray(monSt.autoWidths) && monSt.autoWidths.length > 0)
                ? monSt.autoWidths : null,
            prevOffset: ((this.#scrollOffsets[String(ws)] && this.#scrollOffsets[String(ws)][String(mon)]) || 0),
        };
    }

    // v0.720 self-heal: overlap-glitch detector. Two strip windows sharing
    // (near-)identical frame x means the layout is corrupt (observed once: a
    // ghost-restore retile planned two windows onto the same rect; after that
    // swap silently no-op'd because the snapshot could not trust the rects).
    // Heal = one forced retile, then retry the action once. Grab-safe: the
    // retile skips a workspace with a live MOVE grab.
    #stripGeometryCorrupt(snap) {
        if (!snap) return false;
        const xs = [];
        for (const k of snap.stripKeys) {
            // v0.743: engine-minimized frames are park lies (a parked window
            // copies its edge window's rect) — identical x values there are
            // not visible corruption, both windows are hidden.
            if (this.#engineMinimizedKeys.has(k) || this.#restoringEngineMinimizedKeys.has(k)) continue;
            const r = snap.realizedByKey[k];
            if (!r) continue;
            if (xs.some(x => Math.abs(x - r.x) < 2)) return true;
            xs.push(r.x);
        }
        return false;
    }

    // ---------------------------------------------------------------- retile

    // Every timeout is owned and cancellable. In particular, destroy() must
    // not leave delayed activations/rechecks running against a dead engine.
    #later(delay, callback, group = null) {
        if (this.#destroyed) return 0;
        let id = 0;
        id = Mainloop.timeout_add(delay, () => {
            this.#timers.delete(id);
            if (group) {
                const groupTimers = this.#timerGroups.get(group);
                if (groupTimers) {
                    groupTimers.delete(id);
                    if (!groupTimers.size) this.#timerGroups.delete(group);
                }
            }
            if (!this.#destroyed) callback();
            return false;
        });
        this.#timers.add(id);
        if (group) {
            if (!this.#timerGroups.has(group)) this.#timerGroups.set(group, new Set());
            this.#timerGroups.get(group).add(id);
        }
        return id;
    }

    #cancelTimer(id) {
        if (!id) return;
        try { Mainloop.source_remove(id); } catch (e) {}
        this.#timers.delete(id);
        for (const [group, ids] of this.#timerGroups) {
            if (!ids.delete(id)) continue;
            if (!ids.size) this.#timerGroups.delete(group);
            break;
        }
    }

    #cancelTimerGroup(group) {
        const ids = this.#timerGroups.get(group);
        if (!ids) return;
        for (const id of Array.from(ids)) this.#cancelTimer(id);
        this.#timerGroups.delete(group);
    }

    #cancelEngineMinRechecks() {
        for (const id of Object.values(this.#engineMinRecheckTimers)) this.#cancelTimer(id);
        this.#engineMinRecheckTimers = Object.create(null);
    }

    #cancelRestoreFollowups() {
        for (const id of Object.values(this.#restoreFollowupTimers)) this.#cancelTimer(id);
        this.#restoreFollowupTimers = Object.create(null);
    }

    #cancelMinimizeFollowups() {
        for (const id of Object.values(this.#minimizeFollowupTimers)) this.#cancelTimer(id);
        this.#minimizeFollowupTimers = Object.create(null);
    }

    // v0.761 (D1): BOUNDED RESTORE FOLLOW-UP. #restoreEngineMinimized issues
    // an asynchronous unminimize(); the retile that initiated it skips the
    // still-minimized key, and the hop's geometry signals land inside the
    // 1050ms suppression window — with no further event, the window would
    // strand on its park frame forever (observed after Shift+Super+R when
    // Muffin's hop took longer than the same-turn retile). Poll the pending
    // key with backoff; once it maps, complete the restore and force one
    // retile so the fresh plan places it (or legitimately re-parks it if a
    // later user action moved its slot off-view). A completion elsewhere
    // (activation timer, reconcile) empties the next probe — the guard is
    // the restoring-set membership itself, so duplicate probes are inert.
    #armRestoreFollowup(key) {
        const k = String(key);
        if (this.#restoreFollowupTimers[k]) return;
        const attempt = (delay, tries) => {
            this.#restoreFollowupTimers[k] = this.#later(delay, () => {
                delete this.#restoreFollowupTimers[k];
                if (this.#destroyed || !this.#restoringEngineMinimizedKeys.has(k)) return;
                let w = null;
                try {
                    for (const cand of wu.listAllMetaWindows() || []) {
                        if (String(this.#windowKey(cand)) === k) { w = cand; break; }
                    }
                } catch (e) {}
                if (!w) {
                    // The window closed mid-restore: prune the membership now
                    // instead of waiting for the unmanaged handler.
                    this.#engineMinimizedKeys.delete(k);
                    this.#restoringEngineMinimizedKeys.delete(k);
                    if (this.#ghosts) this.#ghosts.destroy(k);
                    return;
                }
                if (!wu.isMinimized(w)) {
                    this.#restoreEngineMinimized(k, w); // completes: leaves both sets
                    const wsR = this.#wsIndex(w);
                    if (wsR !== null && this.#isTilingEnabled(wsR))
                        this.#retileWorkspaceNow(wsR, { forceRecompute: true });
                    return;
                }
                if (tries < 8) attempt(Math.min(delay * 2, 1600), tries + 1);
            }, 'restore');
        };
        attempt(400, 1);
    }

    // v0.762 (D2): BOUNDED MINIMIZE FOLLOW-UP. #minimizeEngineWindow issues
    // an asynchronous minimize(); until it lands the window still reads
    // NOT-minimized, and a retile inside that gap must not mistake the gap
    // for an external restore (the v0.761 oscillation: reconcile cleared the
    // membership flag, the next pass re-minimized with engineMin=false, and
    // a slot panned past by Super+Left/Right could strand as a bare gap).
    // The probe resolves the hop: once the window reports minimized the
    // pending flag lifts (membership stays — it is honest now); a window
    // that closes mid-hop is pruned; and a minimize the WM never honors
    // drops the flag after the bound so the reconcile can treat the window
    // as live instead of holding the lie forever. Like the restore probe the
    // guard is the membership itself, so duplicate probes are inert.
    #armMinimizeFollowup(key) {
        const k = String(key);
        if (this.#minimizeFollowupTimers[k]) return;
        const attempt = (delay, tries) => {
            this.#minimizeFollowupTimers[k] = this.#later(delay, () => {
                delete this.#minimizeFollowupTimers[k];
                if (this.#destroyed) return;
                if (!this.#engineMinimizedKeys.has(k)) {
                    this.#minimizingEngineMinimizedKeys.delete(k);
                    return;
                }
                let w = null;
                try {
                    for (const cand of wu.listAllMetaWindows() || []) {
                        if (String(this.#windowKey(cand)) === k) { w = cand; break; }
                    }
                } catch (e) {}
                if (!w) {
                    // The window closed mid-hop: prune the membership now.
                    this.#engineMinimizedKeys.delete(k);
                    this.#minimizingEngineMinimizedKeys.delete(k);
                    if (this.#ghosts) this.#ghosts.destroy(k);
                    return;
                }
                if (wu.isMinimized(w)) {
                    // The hop landed — the membership is honest now.
                    this.#minimizingEngineMinimizedKeys.delete(k);
                    return;
                }
                if (tries < 8) attempt(Math.min(delay * 2, 1600), tries + 1);
                else {
                    // The WM never honored the minimize: drop the pending flag
                    // so the retile-end reconcile treats the window as live.
                    this.#minimizingEngineMinimizedKeys.delete(k);
                }
            }, 'minimize');
        };
        attempt(400, 1);
    }

    #retileRevision(ws) {
        return this.#retileRevisions[String(ws)] || 0;
    }

    #cancelScheduledRetile(ws) {
        const key = String(ws);
        if (this.#schedTimers[key]) this.#cancelTimer(this.#schedTimers[key]);
        this.#schedTimers[key] = 0;
    }

    #noteRetileRequest(ws) {
        const key = String(ws);
        this.#retileRevisions[key] = this.#retileRevision(ws) + 1;
        this.#cancelScheduledRetile(ws);
    }

    #activationContext(ws) {
        return { activation: this.#activationSequence, retile: this.#retileRevision(ws) };
    }

    #activationContextCurrent(context, ws) {
        return !!context && context.activation === this.#activationSequence
            && context.retile === this.#retileRevision(ws);
    }

    #clearUntrustedFrames() {
        this.#untrustedFrameTokens.clear();
        if (this.#untrustedFrameKeys) this.#untrustedFrameKeys.clear();
        this.#untrustedFrameKeys = null;
    }

    #markUntrustedFrame(key, timeoutMs, group = null) {
        const k = String(key);
        if (!this.#untrustedFrameKeys) this.#untrustedFrameKeys = new Set();
        const token = {};
        this.#untrustedFrameTokens.set(k, token);
        this.#untrustedFrameKeys.add(k);
        this.#later(timeoutMs, () => {
            // An older cleanup must not clear a newer restore of the same key.
            if (this.#untrustedFrameTokens.get(k) !== token) return;
            this.#untrustedFrameTokens.delete(k);
            if (this.#untrustedFrameKeys) this.#untrustedFrameKeys.delete(k);
            if (this.#untrustedFrameKeys && this.#untrustedFrameKeys.size === 0)
                this.#untrustedFrameKeys = null;
        }, group);
    }

    #scheduleRetile(ws, reason) {
        this.#perfStats.retileScheduled++;
        const key = String(ws);
        this.#logEv(`sched ws=${ws} reason=${reason}`);
        if (this.#sdBool('debugRetileLog', false))
            global.log(`tile-DBG schedule ws=${ws} reason=${reason}`);
        // A newer request replaces the older ordinary debounce. Immediate
        // forced retiles also cancel it through #noteRetileRequest.
        this.#cancelScheduledRetile(ws);
        const revision = this.#retileRevision(ws) + 1;
        this.#retileRevisions[key] = revision;
        this.#schedTimers[key] = this.#later(DEBOUNCE_MS, () => {
            if (this.#retileRevision(ws) !== revision) return;
            this.#schedTimers[key] = 0;
            this.#retileWorkspaceNow(ws, {});
        });
    }

    #retileWorkspaceNow(ws, opts) {
        this.#noteRetileRequest(ws);
        this.#perfStats.retiles++;
        if (!this.#isTilingEnabled(ws)) return;
        // v0.750: consume only THIS workspace's startup rebuild flag.
        // v0.760: a rebuilt startup plan also has no trustworthy pan (#scrollOffsets
        // starts empty) — same stand-down signal as reset-layout.
        const workspaceKey = String(ws);
        if (this.#rebuildWidthsWorkspaces.has(workspaceKey)) {
            this.#rebuildWidthsWorkspaces.delete(workspaceKey);
            opts = Object.assign({}, opts || {}, { forceRecompute: true, rebuildWidths: true, untrustedPrevOffset: true });
        }

        const nMon = global.display.get_n_monitors();
        for (let mon = 0; mon < nMon; mon++) {
            if (!this.#isScrolling(ws, mon)) continue;
            const snap = this.#stripSnapshot(ws, mon);
            if (!snap) continue;
            // Muffin's unminimize completion is observed by #applyRects. Do
            // not let a no-focus gate or an identical-plan fast path bypass
            // that pass while a strip key is still restoring.
            const restorePending = snap.stripKeys.some(k =>
                this.#restoringEngineMinimizedKeys.has(k) && snap.winByKey[k]);

            // v0.742: NO FOCUS, NO MOVEMENT. Every strip move in this design
            // is anchored on an activation; with no focused window (a panel/
            // desktop click unfocused everything, or the last focused window
            // just closed before Muffin refocused) the planner would pick a
            // phantom drop winner and churn the layout — observed: a panel
            // corner click re-tiled the monitor, stretched a window across
            // the boundary and minimized an unrelated one. A transitional
            // activation target or a pending click activation still settles
            // through this path.
            // v0.750: a FORCED retile (reset-layout, the v0.720 geometry
            // self-heal, resize settle) is an explicit "fix this monitor"
            // — the user asked for it, no phantom-winner churn. Without
            // this bypass a frozen/oversized strip on an unfocused monitor
            // could not even be reset (observed 2026-12-19: reset-layout
            // reflowed mon0 while mon1 stayed mass-parked).
            // v0.751: A MEMBERSHIP CHANGE REFLOWS EVEN WITHOUT FOCUS. A close
            // happens WHILE focus is null (the closed window held focus and
            // Muffin has not refocused the survivors yet) — skipping the plan
            // then leaves the strip with a hole until the next unrelated
            // event (observed 2026-12-19: update manager closed, youtube
            // frozen at 50% while every later click said "fully-visible").
            // The v0.742 guard stays for everything it was for: stable
            // membership with no activation is still phantom churn.
            const prevLayGate = (this.#lastLayout[String(ws)] && this.#lastLayout[String(ws)][String(mon)]) || null;
            const membershipMoved = !!(prevLayGate && Array.isArray(prevLayGate.keysInOrder)
                && prevLayGate.keysInOrder.length !== snap.stripKeys.length);
            if (!(opts && opts.forceRecompute) && snap.focusIndex === null && !this.#activeTargetKey()
                && !this.#pendingClickActivation && !membershipMoved && !restorePending) {
                this.#logEv(`focus-null-skip ws=${ws} mon=${mon}`);
                if (this.#sdBool('debugRetileLog', false))
                    global.log(`tile-DBG focus-null-skip ws=${ws} mon=${mon} (no reflow)`);
                continue;
            }
            if (membershipMoved && snap.focusIndex === null) {
                this.#logEv(`focus-null-reflow ws=${ws} mon=${mon} (membership changed)`);
                if (this.#sdBool('debugRetileLog', false))
                    global.log(`tile-DBG focus-null-reflow ws=${ws} mon=${mon} (membership changed, no focus)`);
            }

            const stripKeys = snap.stripKeys;
            const realizedByKey = snap.realizedByKey;

            // v0.752: WIDTH TRUTH PASS — before anything reads the width
            // table (plannerRealized, widthOverrides). Kills the width
            // RATCHET: an AUTO (engine-stamped) cell width that no longer
            // matches a window's honest frame is overwritten with the
            // frame, so a window never stays shrunk to a stale clamped
            // number (observed 2026-12-19: OC table width 611 while its
            // real frame was 926 — every plan brought it back at ~600).
            // USER widths (resizes) are never touched; frames that are
            // just the echo of our own last snap don't re-stamp anything.
            const widthTouched = this.#reconcileAutoWidths(ws, mon, snap);
            if (widthTouched) this.#save('width-truth');

            // v0.743: PLANNER-FACING realized table (see #plannerRealizedFor).
            const plannerRealized = this.#plannerRealizedFor(snap);

            // Grab-safe retile. A grabbed window cannot be moved by the engine,
            // so the focus rule cannot be honoured for it. A live MOVE grab
            // skips the whole strip (the pointer owns the window); a live RESIZE
            // grab makes the grabbed window the PUSH anchor, and the neighbours
            // follow it — applying the snap around a position the grabbed window
            // could never reach is what produced the position swap.
            const grabKey = stripKeys.find(k => this.#movingWindowKeys.has(k) || this.#resizingWindowKeys.has(k));
            let pushKey = (opts && opts.pushKey) ? String(opts.pushKey) : null;
            let skipApplyKey = null;
            if (grabKey && this.#movingWindowKeys.has(grabKey)) {
                this.#perfStats.grabSkips++;
                continue;
            }
            if (!pushKey && grabKey && this.#resizingWindowKeys.has(grabKey)) {
                pushKey = grabKey;
                skipApplyKey = grabKey;
            }

            const wsKey = String(ws);
            const monKey = String(mon);
            const prevLayout = (this.#lastLayout[wsKey] && this.#lastLayout[wsKey][monKey]) || null;
            // A canonical plan deliberately realizes windows in the usable
            // band, while the legacy planner realizes them in the outer-gap
            // inset area. Validate the next retile against the area that the
            // previous plan actually used; otherwise a canonical y/height
            // would look cropped and incorrectly force a legacy snap.
            const visibilityArea = (prevLayout && prevLayout.bandContract)
                ? (snap.bandWorkArea || snap.workArea) : snap.workArea;

            // v0.763: the canonical band is now the DEFAULT for ordinary
            // retiles (see the bandContract computation below), so this
            // flag only feeds the zero-motion gate further up: a retile
            // whose PREVIOUS plan was canonical does not need the legacy
            // gate's realized-in-order blessing. Explicit activation and
            // resize remain the legacy opt-outs.
            const activationIntent = !!(this.#activeTargetKey() || this.#pendingClickActivation
                || (opts && opts.activation));
            const preserveCanonicalBand = !!(prevLayout && prevLayout.bandContract && !activationIntent
                && !pushKey && !(opts && opts.holdAnchor));

            // Membership stable: same window set as the remembered layout, or
            // the live strip matching the persisted order (fresh load).
            let membershipStable = false;
            if (prevLayout && prevLayout.scroll === true
                && Array.isArray(prevLayout.keysInOrder)
                && prevLayout.keysInOrder.length === stripKeys.length) {
                const prevSet = new Set(prevLayout.keysInOrder.map(String));
                membershipStable = stripKeys.every(k => prevSet.has(String(k)));
            }
            if (!membershipStable && !prevLayout && snap.monSt && Array.isArray(snap.monSt.order)
                && snap.monSt.order.length === stripKeys.length) {
                membershipStable = stripKeys.every((k, i) => String(snap.monSt.order[i]) === String(k));
            }

            // v0.719: A CLOSE must not leave a hole — the overflow plan prefers
            // REALIZED widths, so the removed window's share used to stay
            // wallpaper (observed: open + close a terminal, everything froze in
            // place).
            // v0.750 MEMBERSHIP REBUILD (supersedes v0.719's shrink-only
            // rebuild and its "ADDED keeps the realized preference"): ANY
            // join or leave re-derives the strip. The old realized-preference
            // on grow is what let stale sizes compound window after window:
            // park stamps (v0.739) freeze a past arrangement's widths into
            // st.widths, the next join keeps them, the strip grows past the
            // band, and every activation mass-parks the neighbours (the live
            // 4-window "goes wild" and the "brave occupies too much space"
            // of 2026-12-19). So: prune ENGINE stamps (st.autoWidths) from
            // this strip's widths and empty the realized table for this plan
            // — every window re-derives an even share around the USER widths
            // that survive. Frames drift in other ways too (park copies,
            // clamps, past fat plans; a restart cannot tell which frames were
            // park LIES), so opts.rebuildWidths (reset-layout, startup)
            // forces the same re-derivation with no membership change.
            let membershipChanged = false;
            if (opts && opts.rebuildWidths) membershipChanged = true;
            // v0.761: a SCOPED reset (focused monitor only) passes the rebuild
            // through opts.rebuildMonitors instead, so untouched monitors keep
            // their engine stamps and layouts instead of being re-derived too.
            else if (opts && opts.rebuildMonitors && opts.rebuildMonitors.has(mon)) membershipChanged = true;
            if (prevLayout && Array.isArray(prevLayout.keysInOrder))
                membershipChanged = membershipChanged || !membershipStable
                    || prevLayout.keysInOrder.length !== stripKeys.length;
            if (membershipChanged && snap.monSt) {
                const inStrip = new Set(stripKeys.map(String));
                const aw = Array.isArray(snap.monSt.autoWidths) ? snap.monSt.autoWidths : [];
                let pruned = false;
                const prunedKeys = [];
                for (const kS of aw.slice()) {
                    if (inStrip.has(kS) && snap.monSt.widths[kS] !== undefined) {
                        delete snap.monSt.widths[kS];
                        pruned = true;
                        prunedKeys.push(kS);
                    }
                    if (inStrip.has(kS)) aw.splice(aw.indexOf(kS), 1);
                }
                if (pruned) {
                    this.#save('membership-width-rebuild');
                    this.#logEv(`widths-rebuild ws=${ws} mon=${mon} pruned=[${prunedKeys}]`);
                }
            }

            // Zero-motion gate: the ACTIVATION rule. An eligible arrangement is
            // in strip order, overlap-free, and the focus shows its whole area.
            const focusKey = snap.focusIndex !== null ? stripKeys[snap.focusIndex] : null;
            const frFocus = focusKey ? realizedByKey[focusKey] : null;
            // Hyprmon measures the focus against the MONITOR bounds (x only): a window
            // hanging slightly into the panel band still counts as fully shown, so the
            // snap does not fire for it. Only sub-grid rounding gets grace.
            const monB = this.#monitorBounds(mon) || snap.workArea;
            const focusFullyVisible = !!(frFocus && Number.isFinite(frFocus.x) && Number.isFinite(frFocus.width)
                && frFocus.x >= monB.x - EPS && frFocus.x + frFocus.width <= (monB.right || (monB.x + monB.width)) + EPS
                && frFocus.y >= visibilityArea.y - EPS && frFocus.y + frFocus.height <= visibilityArea.y + visibilityArea.height + EPS);

            const realizedInOrder = focusFullyVisible && membershipStable
                && stripKeys.every(k => realizedByKey[k])
                && stripKeys.every((k, i) => i === 0 || realizedByKey[stripKeys[i - 1]].x <= realizedByKey[k].x);

            const viewLeft = visibilityArea.x;
            const viewRight = visibilityArea.x + visibilityArea.width;
            const visibleKeys = stripKeys.filter(k => {
                const r = realizedByKey[k];
                return r && r.x + r.width > viewLeft && r.x < viewRight;
            });

            // A push retile is a user layout change too, not an activation: the
            // gate would freeze the arrangement and neighbours would stop
            // following the grabbed window.
            const gateAllowed = !(opts && opts.forceRecompute) && !pushKey;
            // v0.743: an engine-minimized FOCUS is never gate-eligible. Its
            // realized frame is the park slot — a lie that reads "fully
            // visible" and blesses the arrangement, stacking the restored
            // window onto whatever sits at the old slot (observed 2026-12-18:
            // taskbar-restoring the parked Brave blessed on its stale frame
            // and stacked it onto OC). A ghosted activation is a cropped
            // activation: fall through to the focus rule below (focusGhosted),
            // which snaps it and reflows the strip around it. The restore
            // pass in #applyRects clears the flag once its new slot is fully
            // on screen.
            const focusGhosted = focusKey !== null && this.#engineMinimizedKeys.has(focusKey);
            // NOTE: engine-minimized slots do NOT disqualify the gate. A bless
            // freezes the arrangement, and freezing is exactly right for a
            // minimized slot whose strip rect has not changed: it stays minimized
            // at its crossing/off-view spot. Every path that could change its
            // slot (resize/move end, focus snap, membership change, ghost click,
            // focus-neighbor) forces a recompute, and that is where the restore
            // pass in #applyRects runs. A blanket guard here instead forced a
            // full re-tile on every hover while a ghost was up — which re-scaled
            // unfixed windows and made the strip move under the pointer.
            const gateEligible = !preserveCanonicalBand && !restorePending && !focusGhosted && focusFullyVisible && membershipStable && realizedInOrder
                && stripKeys.every(k => realizedByKey[k]);
            if (gateEligible && !gateAllowed) this.#perfStats.gateForced++;
            else if (gateEligible && realizedStripOverlaps(stripKeys, realizedByKey, { tol: 8, viewLeft, viewRight, parkedKeys: (prevLayout && prevLayout.offscreenKeys) || [] })) {
                this.#perfStats.gateOverlapDeclines++;
            } else if (gateEligible) {
                this.#perfStats.gateBlesses++;
                this.#logEv(`gate-bless ws=${ws} mon=${mon} strip=[${stripKeys}] fi=${snap.focusIndex}`);
                if (this.#sdBool('debugRetileLog', false)) {
                    global.log(`tile-DBG gate-bless mon=${mon} ws=${ws} strip=[${stripKeys}] fi=${snap.focusIndex}`);
                }
                const offscreenKeys = stripKeys.filter(k => !visibleKeys.includes(k));
                const crossingKeys = stripKeys.filter(k => {
                    const r = realizedByKey[k];
                    return r && (r.x < visibilityArea.x - EPS || r.x + r.width > visibilityArea.x + visibilityArea.width + EPS
                        || r.y < visibilityArea.y - EPS || r.y + r.height > visibilityArea.y + visibilityArea.height + EPS);
                });
                this.#lastLayout[wsKey] = this.#lastLayout[wsKey] || Object.create(null);
                this.#lastLayout[wsKey][monKey] = {
                    keysInOrder: stripKeys.slice(),
                    offset: snap.prevOffset,
                    offscreenKeys,
                    crossingKeys,
                    scroll: true,
                };
                this.#persistSettledOrder(ws, mon, stripKeys);
                continue;
            }

            // Focus rule: the activation lacks its whole area => snap it flush
            // to the work-area edge on the side it came from.
            // v0.711: an engine-minimized (ghosted) window is NOT on screen at
            // all — its realized frame rect is the stale park spot, and a
            // minimize-in-place keeps that spot fully inside the monitor, so
            // focusFullyVisible reads TRUE and the snap never fires (observed:
            // [Nemo, Terminal, Brave], Brave -> Terminal activation panned the
            // terminal exactly flush to the left edge, pushing Nemo out with no
            // sliver). A ghosted activation IS a cropped activation: snap it.
            let snapSide = null;
            // focusGhosted is computed above the zero-motion gate (v0.743):
            // a ghosted focus disqualifies the gate, so it always lands here.
            if (!opts.holdAnchor && !pushKey && (focusFullyVisible === false || focusGhosted)
                && membershipStable && frFocus
                && Number.isFinite(frFocus.x) && Number.isFinite(frFocus.width)) {
                const monB = this.#monitorBounds(mon) || snap.workArea;
                const centerX = frFocus.x + frFocus.width / 2;
                snapSide = (centerX < (monB.x + (monB.right || (monB.x + monB.width))) / 2) ? 'left' : 'right';
                this.#perfStats.snapBranch++;
            } else if (pushKey) {
                this.#perfStats.pushRetiles++;
            }

            const sides = this.#overflowSides(mon);
            const peekSlicePx = Math.min(192, Math.max(40, Math.floor(snap.workArea.width * 0.08)));
            // Reset/startup deliberately rebuild from the usable band. Their
            // old pan and a cropped focus are not trustworthy activation
            // intent, so a stale park/copy rectangle must not force the legacy
            // snap planner (and its inset work area) after the state clear.
            const untrustedPrevOffset = !!(opts && opts.untrustedPrevOffset);
            if (untrustedPrevOffset || preserveCanonicalBand) snapSide = null;
            // v0.763: the canonical band is the DEFAULT contract for every
            // ordinary retile — including activation pans (focus-neighbor,
            // ghost click, taskbar activation). The legacy snap planner
            // retained realized/override widths without redistribution
            // (unf0 = 0 -> the budget share applied to nobody), so a pan
            // onto a strip whose visible windows all carried a width left
            // the leftover as an edge void (symptom B). The band contract
            // always fills the band with one canonical width budget.
            // v0.770: resize-push retiles JOIN the band contract. The legacy
            // solver froze the hard pins (976 + 820 on the incident strip)
            // and collapsed the autos to min-lane frames (111px), overflowing
            // the band by 134px until frame-settle gave up (DIVERGED,
            // overlapping neighbours — engine.log 12-22 16:3x mon1). The
            // band gives post-resize autos the canonical pan-independent
            // share; the user's fresh resize width is a hard override the
            // band keeps exactly. Only reveal-hold keeps the legacy solver.
            const bandContract = !(opts && opts.holdAnchor);
            const plannerWorkArea = bandContract ? (snap.bandWorkArea || snap.workArea) : snap.workArea;

            const strip = computeScrollLayout({
                winKeys: stripKeys,
                workArea: plannerWorkArea,
                columns: this.#getScrollingColumns(),
                focusIndex: snap.focusIndex,
                prevOffset: snap.prevOffset,
                innerGap: snap.innerGap,
                widthOverrides: snap.widthOverrides,
                // v0.759: engine-stamped widths are SOFT budget input — the
                // planner re-shares them instead of freezing the leftover as
                // edge gaps. User pins and realized frames stay fixed.
                softWidthKeys: snap.softWidthKeys,
                minWidth: this.#getMinTileSizePx(),
                mode: snapSide ? 'snap' : 'overflow',
                snapSide,
                pushKey: pushKey || null,
                holdAnchor: !!opts.holdAnchor,
                // v0.760: re-derived strips (reset-layout, startup rebuild) get
                // a meaningless prevOffset — the planner's focus-hold pass must
                // stand down there (see scrolling-layout.js untrustedPrev).
                untrustedPrevOffset: !!(opts && opts.untrustedPrevOffset),
                realizedByKey: membershipChanged ? Object.create(null) : plannerRealized,
                parkLeft: sides.parkLeft,
                parkRight: sides.parkRight,
                screen: this.#screenBounds(),
                monitor: this.#monitorBounds(mon),
                focusRealized: frFocus ? { x: frFocus.x, width: frFocus.width } : null,
                peekPx: peekSlicePx,
                minSlicePx: peekSlicePx,
                // Canonical band plans use final virtual intersections for
                // slivers and one width budget. Reveal holds keep the legacy
                // solver; activation
                // snaps (v0.763) and resize pushes (v0.770) run on the band.
                bandContract,
                // v0.708: cropped-activation sliver — the activation snap moves
                // inland by this many px so the cropped-side neighbour keeps a
                // clickable ghost sliver (0 = the old flush snap).
                // v0.709: default 36 -> 72. A 36px sliver (+ the outerGap band)
                // was too thin to recognise or click reliably and cut the
                // neighbour's decoration mid-element; 72 doubles the usable
                // strip while keeping the inland shift modest.
                snapPeekPx: Math.max(0, Math.floor(this.#sdNum('snapPeekPx', 72))),
                minimizeOffscreen: this.#sdBool('minimizeOffscreenWindows', true),
                // v0.745: park collapse — the ghost lane width and the live
                // monitor mirror (which crossing slots survive as live hangs
                // instead of collapsing; mirrors #slotLiveHangable).
                ghostSliverPx: this.#sdNum('ghostSliverPx', 18),
                monitors: this.#monitorGeometries(),
            });

            // v0.738: IDENTICAL-PLAN GUARD. When a recompute reproduces the
            // plan already remembered — same strip order, same offset, same
            // off-view set — and no grab is in flight, re-applying it cannot
            // change anything, and re-applying it is exactly what kept re-
            // minimizing the same ghost slots for 45 s straight (observed:
            // gate-bless then an identical full re-layout every 1-2 s).
            // Skip the re-apply; the remembered layout stands. Restore paths
            // (taskbar/Alt+Tab) force a CHANGED plan (the restored window is
            // mapped, widths/realized shift), so they still run. Canonical
            // plans also compare their width/ghost signature: equal offsets
            // with different band budgets are not identical geometry.
            const bandPlanSame = !strip.bandContract
                || (prevLayout && prevLayout.bandContract && prevLayout.bandSignature === strip.bandSignature);
            if (prevLayout && prevLayout.scroll === true && bandPlanSame && !pushKey && !opts.forceRecompute
                && !restorePending && membershipStable
                && Array.isArray(prevLayout.keysInOrder)
                && strip.keysInOrder.length === prevLayout.keysInOrder.length
                && strip.keysInOrder.every((k, i) => String(prevLayout.keysInOrder[i]) === String(k))
                && strip.offset === prevLayout.offset) {
                const pOff = (prevLayout.offscreenKeys || []).map(String);
                const pCross = (prevLayout.crossingKeys || []).map(String);
                if (strip.offscreenKeys.length === pOff.length
                    && strip.offscreenKeys.every(k => pOff.indexOf(String(k)) >= 0)
                    && Array.isArray(prevLayout.crossingKeys)
                    && strip.crossingKeys.length === pCross.length
                    && strip.crossingKeys.every(k => pCross.indexOf(String(k)) >= 0)) {
                    this.#perfStats.gateBlesses++;
                    continue;
                }
            }

            this.#scrollOffsets[wsKey] = this.#scrollOffsets[wsKey] || Object.create(null);
            this.#scrollOffsets[wsKey][monKey] = strip.offset;
            {
                const rk = Object.keys(strip.rectByKey)
                    .map(k => `${k}@${Math.round(strip.rectByKey[k].x)},${Math.round(strip.rectByKey[k].width)}`).join(' ');
                const rz = Object.keys(snap.realizedByKey)
                    .map(k => `${k}@${Math.round(snap.realizedByKey[k].x)},${Math.round(snap.realizedByKey[k].width)}`).join(' ');
                if (this.#sdBool('debugRetileLog', false)) {
                    global.log(`tile-DBG mon=${mon} ws=${ws} strip=[${stripKeys}] fi=${snap.focusIndex} prevOff=${snap.prevOffset} ` +
                        `snapSide=${snapSide} -> off=${strip.offset} offscreen=[${strip.offscreenKeys}] crossing=[${strip.crossingKeys}] ` +
                        `rects {${rk}} realized {${rz}} ovw=${JSON.stringify(snap.widthOverrides || {})}`);
                }
                // v0.752: LIVE FRAMES — the actual on-screen frame of every
                // strip window at plan time. A torn render (title bar wider
                // than the engine's column, e.g. Nemo restored at ~1882 while
                // planned 933) shows up HERE as a live width that no planned
                // rect or width-table cell explains.
                const live = snap.stripKeys.map(k => {
                    const win = snap.winByKey[k];
                    let fr = null; try { fr = win && win.get_frame_rect(); } catch (e) {}
                    const mn = this.#engineMinimizedKeys.has(k) ? 'm' : (wu.isMinimized(win) ? 'M' : '');
                    return fr ? `${k}@${Math.round(fr.x)},${Math.round(fr.width)}${mn}` : `${k}@?${mn}`;
                }).join(' ');
                this.#logEv(`plan-scroll ws=${ws} mon=${mon} strip=[${stripKeys}] fi=${snap.focusIndex} off=${strip.offset} ` +
                    `offscreen=[${strip.offscreenKeys}] crossing=[${strip.crossingKeys}] rects {${rk}} live {${live}} ovw=${JSON.stringify(snap.widthOverrides || {})}`);
            }
            this.#lastLayout[wsKey] = this.#lastLayout[wsKey] || Object.create(null);
            this.#lastLayout[wsKey][monKey] = {
                keysInOrder: strip.keysInOrder.slice(),
                offset: strip.offset,
                offscreenKeys: strip.offscreenKeys.slice(),
                crossingKeys: strip.crossingKeys.slice(),
                scroll: true,
                bandContract: !!strip.bandContract,
                bandSignature: strip.bandSignature || null,
            };
            this.#persistSettledOrder(ws, mon, strip.keysInOrder);

            this.#applyRects(snap, strip, skipApplyKey);
            this.#markStatusDirty();
        }
        this.#reconcileEngineMinimized();
    }

    #applyRects(snap, strip, skipApplyKey) {
        const minimizeOn = this.#sdBool('minimizeOffscreenWindows', true);
        const wa = strip.bandContract ? (snap.bandWorkArea || snap.workArea) : snap.workArea;
        // Legacy ghost slices clip to the MONITOR rect, not the tiling work
        // area: an overhanging window's on-screen portion runs to the screen
        // edge. Canonical band slivers are different: they belong to the band
        // itself, so outer-gap wallpaper can never become part of a ghost.
        const clip = strip.bandContract ? wa : (snap.monitor || wa);
        const focusKey = (snap.focusIndex !== null && strip.keysInOrder[snap.focusIndex]) || null;
        // Not-fully-on-screen slots: crossing (in view, rect reaches past the
        // work area) and offscreen (out of the viewport — parked ones copy the
        // edge window's rect, which is a fake position; they have no true
        // visible slice). These are the minimize candidates.
        const offscreenSet = new Set(strip.offscreenKeys.map(String));
        const crossingSet = new Set(strip.crossingKeys.map(String));

        for (const k in strip.rectByKey) {
            // The window under a live resize grab keeps where the pointer left
            // it: the model already treats its live position as the push anchor.
            if (skipApplyKey && k === skipApplyKey) continue;
            const w = snap.winByKey[k];
            if (!w) continue;
            const rect = strip.rectByKey[k];
            if (!rect) continue;

            const isFocus = (focusKey === k);
            const isOffscreen = offscreenSet.has(k);
            const isCrossing = crossingSet.has(k);
            // v0.758: the ghost decision — does this minimized slot still PAINT
            // on the physical monitor, or is it FULLY off-screen (no ghost) —
            // lives in scrolling-layout.slotKeepsGhost, used at both minimize
            // sites below.
            // v0.727: LIVE HANG. A crossing slot whose strict MAJORITY stays
            // inside this strip's own MONITOR — and whose overhang does not
            // reach into ANOTHER monitor — is not minimized: the real window
            // keeps its slot hanging past the work-area edge (hyprland-like
            // flanking; refocus is a native click on the visible slice + the
            // usual reveal pan). Crossing slots that overhang onto another
            // monitor, and fully parked (off-view) slots, keep the v0.723
            // minimize + ghost treatment.
            const crossingHang = !strip.bandContract && isCrossing && !isOffscreen && this.#slotLiveHangable(rect, snap.monitor);
            const needsMinimize = minimizeOn && !isFocus && (isOffscreen || (isCrossing && !crossingHang));
            let engineMin = this.#engineMinimizedKeys.has(k);
            // unminimize() is asynchronous in Muffin. Keep the key in the
            // strip (and out of all width-truth passes) until the window is
            // actually mapped again; never re-assert the hide in the meantime.
            if (this.#restoringEngineMinimizedKeys.has(k)) {
                if (wu.isMinimized(w)) continue;
                this.#restoreEngineMinimized(k, w);
                engineMin = this.#engineMinimizedKeys.has(k);
            } else if (engineMin && !wu.isMinimized(w)
                && !this.#minimizingEngineMinimizedKeys.has(k)) {
                // v0.761 (D2): STALE FLAG. The window was restored externally
                // (taskbar, wmctrl, a panel action) while the membership flag
                // lingered — the retile-end reconcile never caught it because
                // no retile ran inside the minimize's suppression window.
                // v0.762: NOT when our own minimize hop is still in flight —
                // isMinimized() reads false until Muffin lands it, and that
                // gap is not an external restore (completing it here would
                // clear the flag mid-hop and strand the window).
                // Complete it HERE so the placement/minimize below treats the
                // window as live instead of painting a ghost over a visible
                // window and skipping its apply. The frame it came back on is
                // the last park snap — possibly a lie — so mark it untrusted
                // before either branch can learn from it (mirrors the
                // reconcile external-restore path).
                this.#restoreEngineMinimized(k, w);
                if (!this.#untrustedFrameKeys) this.#untrustedFrameKeys = new Set();
                this.#untrustedFrameKeys.add(k);
                engineMin = false;
            }

            // Engine-minimized window whose slot is fully on screen again:
            // restore it (ghost destroyed) and let the apply below place it.
            if (engineMin && !needsMinimize) {
                this.#restoreEngineMinimized(k, w);
                if (wu.isMinimized(w)) continue;
            } else if (engineMin && needsMinimize) {
                // Still hanging: stay minimized. Refresh the ghost for crossing
                // slots. v0.740: PARKED/off-view slots keep their sliver too
                // whenever the planned rect still has an ON-MONITOR slice —
                // the work-area clip hides it, but the monitor runs past the
                // work-area edge, and without the ghost the window lost its
                // only visible marker (observed: Alt+Tab past Nemo re-parked
                // it and the left-edge sliver vanished — "not always there
                // when there should be one"). Only rects fully off the
                // monitor have nothing to mark.
                // v0.728: EXCEPT when the user is mid-restore (taskbar click,
                // Alt+Tab): Muffin applies unminimize asynchronously, so the
                // stale minimized flag here must not hard-re-assert the hide —
                // observed: clicking the extension's own taskbar entry re-
                // minimized it, repeatedly. Arm a short recheck: if the window
                // comes back, it wins (reconcile + retile + activation target).
                if (this.#activationIsIntentional()) this.#armEngineMinRecheck(k);
                // v0.743: parked / seam-touching slots get the thin edge
                // sliver, never the full clipped clone (a parked slot's rect
                // is a copied edge rect — full monitor width — and a straddle
                // rect's clipped clone was the near-fullscreen mon1-edge
                // ghost). Only a slot fully on this monitor keeps the
                // whole-rect ghost.
                // v0.745 PARK COLLAPSE: when the planner collapsed this
                // slot's width to zero it also emitted a ghost LANE flush
                // after the last surviving cell (or before the first) — use
                // it instead of the edge sliver: the marker sits where the
                // window really was in the strip, and the wallpaper is only
                // visible beyond the strip end.
                const lane = (strip.ghostLaneByKey && strip.ghostLaneByKey[k]) || null;
                // v0.758: the planner lane must NOT override the rule above — a
                // slot FULLY off the monitor gets no ghost (README: "Fully
                // off-screen: minimized with no ghost"), even when the planner
                // emitted a lane marking where it sat in the strip. Only a slot
                // that still PAINTS on the monitor (not offscreen, or off-view
                // yet overlapping the physical monitor) keeps a ghost marker.
                if (strip.bandContract) {
                    // Canonical plans carry the final ghost decision explicitly.
                    // A fully off-view slot has no lane and therefore no ghost;
                    // never resurrect one from a parked/copied rectangle.
                    const side = (strip.ghostSideByKey && strip.ghostSideByKey[k]) || null;
                    if (lane && side) this.#ghostSliverFor(k, w, rect, clip, side, lane);
                    else this.#ghosts.destroy(k);
                } else if (slotKeepsGhost(isOffscreen, rect, clip)) {
                    const side = isOffscreen
                        ? ((strip.parkSideByKey && strip.parkSideByKey[k]) || this.#touchSide(rect, clip))
                        : this.#touchSide(rect, clip);
                    if (lane) this.#ghostSliverFor(k, w, rect, clip, side, lane);
                    else if (side) this.#ghostSliverFor(k, w, rect, clip, side);
                    else {
                        // v0.756: a minimized window reached the FULL-CLONE ghost
                        // fallback with no lane and no side. Parked/crossing slots
                        // must always sliver, so this should never fire — log a
                        // warning so the path is auditable if it ever does.
                        this.#logEv(`WARN ghost-fullclone-fallback key=${k} ` +
                            `isOffscreen=${isOffscreen} rect=${Math.round(rect.x)},${Math.round(rect.y)} ` +
                            `${Math.round(rect.width)}x${Math.round(rect.height)}`);
                        this.#refreshGhostForRect(k, w, rect, clip);
                    }
                } else this.#ghosts.destroy(k);
                continue;
            }

            // Minimize pass: a non-focused window whose tile is not fully in the
            // work area is minimized and a ghost marks its spot (hyprland-like).
            // Windows that refuse minimization keep the old lower/park behavior.
            if (crossingHang) {
                // v0.727: this window hangs live instead — an old ghost from a
                // pre-v0.727 arrangement is retired so no click target remains.
                if (this.#ghosts) this.#ghosts.destroy(k);
                if (this.#sdBool('debugRetileLog', false)) {
                    global.log(`tile-DBG live-hang key=${k} rect=${Math.round(rect.x)},${Math.round(rect.y)} ` +
                        `${Math.round(rect.width)}x${Math.round(rect.height)} focus=${focusKey}`);
                }
            }
            if (needsMinimize && wu.canMinimize(w)) {
                if (!wu.isMinimized(w)) {
                    // v0.739: WIDTH SURVIVES THE PARK. #minimizeEngineWindow
                    // snaps the window onto its slot before hiding it, and
                    // Muffin CLAMPS the frame at unminimize when that frame
                    // hung past the screen edge — either way the width the
                    // planner sees after a restore is a lie (observed: Brave
                    // 1461 -> 364 -> 518 across park cycles). Stamp the REAL
                    // frame width as the cell-width override now, while the
                    // frame is still the user's arrangement. A learned
                    // override (resize) wins over this one; a window already
                    // minimized by the engine has a fake frame and is skipped.
                    if (!strip.bandContract && !engineMin && !this.#engineMinimizedKeys.has(k)
                        && !(this.#untrustedFrameKeys && this.#untrustedFrameKeys.has(k))
                        && snap.monSt && snap.monSt.widths && snap.monSt.widths[k] === undefined) {
                        try {
                            const fr0 = w.get_frame_rect();
                            if (fr0 && fr0.width > 0) {
                                snap.monSt.widths[k] = Math.max(1,
                                    Math.floor(fr0.width) + Math.max(0, Math.floor(snap.innerGap || 0)));
                                // v0.750: this is an ENGINE stamp — mark it.
                                if (snap.monSt.autoWidths.indexOf(k) < 0) snap.monSt.autoWidths.push(k);
                                this.#save('park-width-override');
                            }
                        } catch (e) {}
                    }
                    this.#logEv(`minimize key=${k} (${isOffscreen ? 'offscreen' : 'crossing'}) ` +
                        `rect=${Math.round(rect.x)},${Math.round(rect.y)} ${rect.width}x${rect.height} focus=${focusKey} engineMin=${engineMin}`);
                    if (this.#sdBool('debugRetileLog', false)) {
                        global.log(`tile-DBG minimize key=${k} (${isOffscreen ? 'offscreen' : 'crossing'}) ` +
                            `rect=${Math.round(rect.x)},${Math.round(rect.y)} ${rect.width}x${rect.height} ` +
                            `focus=${focusKey} engineMin=${engineMin}`);
                    }
                    const canonicalLane = (strip.ghostLaneByKey && strip.ghostLaneByKey[k]) || null;
                    const canonicalSide = (strip.ghostSideByKey && strip.ghostSideByKey[k]) || null;
                    this.#minimizeEngineWindow(k, w, rect, wa,
                        // Canonical ghosts exist only when the final plan
                        // explicitly emitted both a lane and a side. Legacy
                        // plans retain their physical-monitor visibility rule.
                        strip.bandContract ? !!(canonicalLane && canonicalSide) : slotKeepsGhost(isOffscreen, rect, clip), clip,
                        strip.bandContract ? canonicalSide : (isOffscreen
                            ? ((strip.parkSideByKey && strip.parkSideByKey[k]) || this.#touchSide(rect, clip))
                            : this.#touchSide(rect, clip)),
                        // v0.745: flush-at-strip-end ghost lane (planner).
                        canonicalLane,
                        // v0.752: PARK SNAP CLAMP. A park slot may be computed
                        // off-view (x left of the work area — ON the neighbour
                        // monitor — or hanging past this monitor's edge). Snap
                        // the CLAMPED slot instead: the frame gets an honest
                        // in-band position, the ghost clone is guaranteed to
                        // overlap the clip, and un-minimizing never restores a
                        // garbage frame (observed: Brave minimized-in-place
                        // for cycles, then surfaced at x5246 — invisible on
                        // BOTH monitors, its ghost sliver blank).
                        this.#clampSlotIntoWorkArea(rect, wa));
                    continue; // no geometry apply — it is hidden
                }
                if (!engineMin) {
                    // User-minimized: out of scope. No ghost, no auto-restore.
                    continue;
                }
            }

            // Seam guard (v0.743, any-touch). A live snap onto a rect that
            // REACHES into another monitor is refused: Muffin clamps at the
            // SCREEN edge, not the monitor edge, so mid-screen a straddle
            // lands on the neighbour (and #monitorOfWindow's frame-rect rule
            // can reassign the window into the neighbour strip — Nemo sliver
            // ghost-click, 2026-12-17). The window keeps its current frame.
            // (Minimized slots get the same treatment in #minimizeEngineWindow.)
            if (this.#slotTouchesAnotherMonitor(rect, wa)) {
                if (this.#sdBool('debugRetileLog', false)) {
                    global.log(`tile-DBG snap-skip key=${k} rect=${Math.round(rect.x)},${Math.round(rect.y)} ` +
                        `${rect.width}x${rect.height} (slot reaches another monitor)`);
                }
                continue;
            }

            this.#suppressGeomUntilByKey[k] = Date.now() + SUPPRESS_MS;
            try { wu.snapToRect(w, rect); } catch (e) {}
            this.#noteApplied(k, rect); // v0.752 echo guard for the width-truth pass
            // v0.750: the window now sits on its PLANNED rect — its frame is
            // honest again, lift any untrusted-lie filter over it.
            if (this.#untrustedFrameKeys && this.#untrustedFrameKeys.has(String(k))) {
                this.#untrustedFrameKeys.delete(String(k));
            }
        }

        // Lowering pass: never for a minimized window (no on-screen presence).
        // Covers crossing windows, parked/off-view windows that refused
        // minimization, and LIVE-HUNG windows — a kept-visible window hanging
        // past the work-area edge (v0.727) that is in neither flag list. The
        // focused window is never in these sets (focus is fully visible), so
        // it keeps its place above the flanking stack.
        const hangSet = new Set();
        for (const k in strip.rectByKey) {
            const rect = strip.rectByKey[k];
            if (!rect) continue;
            const cx = rect.x + rect.width / 2, cy = rect.y + rect.height / 2;
            if (cx >= wa.x && cx <= wa.x + wa.width && cy >= wa.y && cy <= wa.y + wa.height) continue;
            if (focusKey === k) continue;
            hangSet.add(k);
        }
        for (const k of strip.crossingKeys) {
            if (this.#engineMinimizedKeys.has(k)) continue;
            const w = snap.winByKey[k];
            if (!w) continue;
            try { w.lower(); } catch (e) {}
        }
        for (const k of strip.offscreenKeys) {
            if (this.#engineMinimizedKeys.has(k)) continue;
            const w = snap.winByKey[k];
            if (!w) continue;
            try { w.lower(); } catch (e) {}
        }
        for (const k of hangSet) {
            if (this.#engineMinimizedKeys.has(k)) continue;
            const w = snap.winByKey[k];
            if (!w) continue;
            try { w.lower(); } catch (e) {}
        }
    }

    // -------------------------------------------------- minimize + ghost preview

    // Ghost for a crossing slot: the monitor-clipped slice of the window's
    // target rect. The clone content is aligned to the FULL target rect so the
    // visible slice matches where the window sits. Clipping to the monitor (not
    // the work area) keeps an overhanging window's ghost flush with the screen
    // edge instead of leaving an outerGap-wide wallpaper band.
    #refreshGhostForRect(key, w, rect, clip) {
        if (!this.#ghosts) return;
        const slice = intersectRect(rect, clip);
        if (!slice) { this.#ghosts.destroy(key); return; }
        this.#ghosts.ensure(key, w, slice, rect);
    }

    // v0.743: GHOST SLIVER — the ghost for a parked or seam-touching minimized
    // slot. The old behavior ghosted the slot's FULL rect (a parked slot's rect
    // is a copied edge rect — full monitor width), painting a near-fullscreen
    // clone on overlay_group above every window (observed 2026-12-18: "a
    // near-fullscreen ghost centered on mon1"). The sliver is `ghostSliverPx`
    // wide, flush on the monitor edge the slot is cut at, and shows the window's
    // edge nearest the viewport (a left-parked window shows its RIGHT edge, a
    // right-parked one its LEFT) — enough to recognise and click ("transit
    // into"), never enough to mask a neighbour. The edge window itself IS the
    // full marker; the sliver only marks the hidden one.
    #ghostSliverFor(key, w, rect, clip, side, lane) {
        if (!this.#ghosts) return;
        // v0.745: PARK COLLAPSE lane — a planner-emitted marker flush at the
        // strip end (not the monitor edge). Same content rule (the window
        // edge nearest the lane), different placement. The lane rect is
        // monitor-contained and gap-free by planner construction.
        if (lane) {
            const lside = side || (lane.x + lane.width / 2 >= rect.x + rect.width / 2 ? 'right' : 'left');
            const target = (lside === 'left')
                ? { x: lane.x + lane.width - rect.width, y: rect.y, width: rect.width, height: rect.height }
                : { x: lane.x, y: rect.y, width: rect.width, height: rect.height };
            this.#ghosts.ensure(key, w, lane, target);
            return;
        }
        const sliver = computeGhostSliver(clip, rect, side, this.#sdNum('ghostSliverPx', 18));
        if (!sliver) {
            // v0.756: sliver computation returned null despite a side — falling
            // back to a full-clone ghost. Log so this path is auditable.
            this.#logEv(`WARN ghost-fullclone-nosliver key=${key} side=${side || '-'}` +
                ` rect=${Math.round(rect.x)},${Math.round(rect.y)} ${Math.round(rect.width)}x${Math.round(rect.height)}`);
            this.#refreshGhostForRect(key, w, rect, clip);
            return;
        }
        this.#ghosts.ensure(key, w, sliver.slice, sliver.target);
    }

    #minimizeEngineWindow(key, w, rect, wa, withGhost, clip, sliverSide, lane, snapRect) {
        // The minimize animation outlives SUPPRESS_MS; keep our own geometry
        // side-effects out of the re-tile trigger for the whole animation.
        this.#suppressGeomUntilByKey[key] = Date.now() + SUPPRESS_MS * 3;
        // Park the window on its strip slot BEFORE snapshotting it for the
        // ghost. A minimized window is never snapToRect'ed by the apply pass, so
        // its live frame can be a stale size/position that differs from the
        // layout rect; the clone would then overflow the work-area clip and
        // slice the title-bar buttons (close). Snapping first makes the frame
        // match the target rect so the ghost renders the decorations whole.
        //
        // UNLESS the slot REACHES into another monitor (v0.743, any-touch —
        // the old strict-majority rule let own-majority straddles through):
        // the planner's "the WM clamps what it can" assumption does NOT hold
        // mid-screen — Muffin clamps at the SCREEN edge, so a straddling
        // programmatic rect lands on the neighbour (observed 2026-12-18: a
        // slot 914px onto mon0 snapped across the seam, and the ghost painted
        // a ~997px clone at mon1's left edge). Snapping there would also feed
        // the frame-rect majority rule (#monitorOfWindow) a foreign-majority
        // frame and reassign the window to the neighbour's strip ("lost
        // window", Brave -> mon0, 2026-12-15). Minimize IN PLACE: the window
        // keeps its own honest frame; the ghost marks the slot with a thin
        // edge sliver (v0.743) instead of a full-size clone.
        if (this.#slotTouchesAnotherMonitor(rect, wa)) {
            // v0.752: with the CLAMPED slot the snap is back ON for these
            // cases — a clamped rect sits fully inside this monitor's work
            // area, so it can never reach the neighbour; only a missing
            // clamp falls back to minimize-in-place.
            if (snapRect && !this.#slotTouchesAnotherMonitor(snapRect, wa)) {
                this.#logEv(`park-snap-clamped key=${key} slot=${Math.round(rect.x)},${rect.width} -> ${Math.round(snapRect.x)},${snapRect.width}`);
                if (this.#sdBool('debugRetileLog', false)) {
                    global.log(`tile-DBG park-snap-clamped key=${key} slot=${Math.round(rect.x)},${Math.round(rect.width)} -> snap=${Math.round(snapRect.x)},${Math.round(snapRect.width)} (was minimize-in-place)`);
                }
                try { wu.snapToRect(w, snapRect); } catch (e) {}
                this.#noteApplied(key, snapRect);
            } else {
                this.#logEv(`minimize-in-place key=${key} (crosses monitors, park snap skipped)`);
                if (this.#sdBool('debugRetileLog', false)) {
                    global.log(`tile-DBG minimize-in-place key=${key} (slot reaches another monitor — park snap skipped)`);
                }
            }
        } else {
            const useRect = snapRect || rect;
            try { wu.snapToRect(w, useRect); } catch (e) {}
            this.#noteApplied(key, useRect);
        }
        // Capture the ghost BEFORE minimizing: the clone of the compositor
        // actor (decorations included) is taken while the window is mapped.
        // v0.743: parked / seam-touching slots get the thin edge sliver.
        if (withGhost) {
            if (lane || sliverSide) this.#ghostSliverFor(key, w, rect, clip || wa, sliverSide, lane);
            else {
                // v0.756: full-clone ghost fallback with no lane/side — should
                // never fire for a parked/crossing slot. Log so the path is
                // auditable if it ever does.
                this.#logEv(`WARN ghost-fullclone-fallback key=${key} ` +
                    `rect=${Math.round(rect.x)},${Math.round(rect.y)} ${Math.round(rect.width)}x${Math.round(rect.height)}`);
                this.#refreshGhostForRect(key, w, rect, clip || wa);
            }
        } else this.#ghosts.destroy(key);
        this.#engineMinimizedKeys.add(key);
        try {
            // Meta.Window.minimize() takes no timestamp arg (Cinnamon 6.6).
            w.minimize();
            // v0.762 (D2): the hop is asynchronous — mark it pending so the
            // retile-end reconcile and the apply pass do NOT read the still-
            // false isMinimized() as an external restore and clear the flag.
            this.#minimizingEngineMinimizedKeys.add(key);
        } catch (e) {
            // Minimization refused after all: fall back to the old behavior.
            this.#engineMinimizedKeys.delete(key);
            this.#minimizingEngineMinimizedKeys.delete(key);
            this.#ghosts.destroy(key);
        }
    }

    // v0.743: ANY-TOUCH seam guard (replaces the v0.731 strict-majority rule).
    // True when `rect` overlaps ANY other monitor (2px seam tolerance, y must
    // overlap). The engine never programmatically places a window on a rect
    // that REACHES into a neighbouring monitor: Muffin clamps at the SCREEN
    // edge, not the monitor edge, so mid-screen a "clamped" straddle lands on
    // the neighbour (observed 2026-12-18: a snap plan put a slot 914px onto
    // mon0, the engine snapToRect'd it across the seam and the ghost painted
    // a ~997px clone at mon1's left edge — the "near-fullscreen ghost"). The
    // strict-majority rule let every own-majority straddle through; ANY touch
    // is refused: the window is minimized IN PLACE (keeps its own frame) or
    // its live snap is skipped. A slot whose excess is off-SCREEN (no monitor
    // there, e.g. the overflow side of the leftmost/rightmost monitor) still
    // parks normally — that clamp IS safe.
    #slotTouchesAnotherMonitor(rect, wa) {
        if (!rect || !wa) return false;
        try {
            const n = global.display.get_n_monitors();
            if (!Number.isFinite(n) || n <= 1) return false;
            const monitors = [];
            for (let i = 0; i < n; i++) {
                const g = global.display.get_monitor_geometry(i);
                if (g) monitors.push(g);
            }
            return rectTouchesOtherMonitor(rect, wa, monitors);
        } catch (e) {
            return false;
        }
    }

    // v0.743: which edge of `mon` does `rect` reach past (for the ghost
    // sliver side)? 'left' / 'right', or null when it reaches neither.
    #touchSide(rect, mon) {
        if (!rect || !mon) return null;
        if (rect.x < mon.x - 2) return 'left';
        if (rect.x + rect.width > mon.x + mon.width + 2) return 'right';
        return null;
    }

    // v0.727: LIVE HANG predicate for a crossing slot rect. True when the
    // window may stay a real mapped window hanging past the work-area edge:
    //  - a STRICT MAJORITY of the rect's width lies inside the strip's own
    //    monitor (monB, from #monitorBounds) — the overhang is off-VIEW, not
    //    off-MONITOR;
    //  - the rect does NOT reach into any other monitor (1px seam tolerance) —
    //    an overhang onto a neighbouring monitor is the user-rejected case:
    //    that window minimizes + ghosts instead.
    // Fully parked (off-view) slots are handled by the caller via the
    // offscreen flag and never reach this predicate.
    #slotLiveHangable(rect, monB) {
        if (!rect || !monB || !(rect.width > 0)) return false;
        try {
            const rx0 = rect.x, rx1 = rect.x + rect.width;
            const ownW = Math.max(0, Math.min(rx1, monB.x + monB.width) - Math.max(rx0, monB.x));
            if (ownW * 2 <= rect.width) return false; // majority must stay on own monitor
            const n = global.display.get_n_monitors();
            for (let i = 0; i < n; i++) {
                const g = global.display.get_monitor_geometry(i);
                if (!g) continue;
                // skip the strip's own monitor (geometry-identity match)
                if (g.x === monB.x && g.y === monB.y && g.width === monB.width && g.height === monB.height) continue;
                const ox = Math.max(0, Math.min(rx1, g.x + g.width) - Math.max(rx0, g.x));
                if (ox > 1) return false; // overhang reaches a neighbour monitor
            }
            return true;
        } catch (e) {
            return false;
        }
    }

    #restoreEngineMinimized(key, w) {
        key = String(key);
        if (!w) {
            this.#engineMinimizedKeys.delete(key);
            this.#restoringEngineMinimizedKeys.delete(key);
            this.#minimizingEngineMinimizedKeys.delete(key);
            if (this.#ghosts) this.#ghosts.destroy(key);
            return;
        }
        if (wu.isMinimized(w)) {
            // Do not delete the engine-minimized membership here. Muffin's
            // unmap->map hop is asynchronous; a retile in that interval must
            // still see the window's strip slot and must not re-derive widths
            // from a temporary two-window membership.
            if (!this.#restoringEngineMinimizedKeys.has(key)) {
                this.#logEv(`restore key=${key}`);
                if (this.#sdBool('debugRetileLog', false)) global.log(`tile-DBG restore key=${key}`);
                this.#engineMinimizedKeys.add(key);
                this.#restoringEngineMinimizedKeys.add(key);
                if (this.#ghosts) this.#ghosts.destroy(key);
                this.#suppressGeomUntilByKey[key] = Date.now() + SUPPRESS_MS * 3;
                // v0.762 (D2): a restore supersedes any pending minimize hop
                // for this key (e.g. Super+Left/Right fired while the hop was
                // still in flight). Drop the flag so the reconcile does not
                // keep holding the window as engine-minimized once the
                // unminimize lands.
                this.#minimizingEngineMinimizedKeys.delete(key);
                try { w.unminimize(); } catch (e) {}
                // Capture the frame after the actual unmap->map hop. A WM
                // restore can otherwise bring back a stale park width.
                this.#logSettledFrame(key, w, 'restore');
                // v0.761 (D1): the hop is asynchronous and its geometry signals
                // land inside the suppression window above. If the retile that
                // initiated this restore already skipped the key — or nothing
                // else re-tiles at all (reset!) — the window would strand on
                // its park frame. Arm the bounded follow-up that completes the
                // restore and re-tiles once the window maps. ONLY while the
                // window is still minimized: a compositor that maps it
                // synchronously needs no probe (the next apply/reconcile
                // completes it), and an inert probe would just be timer noise.
                // NOTE: unlike the recheck probes this one does NOT mark an
                // activation target, so a newer activation cannot make it
                // steal the pan back — it stays armed on purpose, because
                // canceling it would strand the window when the activation's
                // retile skips the still-minimized key.
                if (wu.isMinimized(w)) this.#armRestoreFollowup(key);
            }
            return;
        }
        // The compositor has completed the restore. Only now may the key
        // leave the engine-minimized/restoring sets. (v0.762: also drop any
        // stale pending-minimize flag — the window is demonstrably live.)
        this.#engineMinimizedKeys.delete(key);
        this.#restoringEngineMinimizedKeys.delete(key);
        this.#minimizingEngineMinimizedKeys.delete(key);
        if (this.#ghosts) this.#ghosts.destroy(key);
    }

    // v0.754: TARGET-FIRST RECOVERY FOR TAB-SWITCH. A WM-issued window switch
    // (Alt+Tab / Alt+` / menu / taskbar / window-list icon click) landed focus
    // on `k` without the engine issuing an activation, so no activation target
    // protects `k` through the async un-minimize. When `k` is engine-minimized,
    // its frame is a park lie and the debounced re-tile would plan around a
    // stale target and the strip would "skip and jump." Recover it FIRST:
    // stand in as the activation target, un-minimize it, suppress the transition
    // geometry, confirm it is open and active, then force the re-tile so the
    // focus-snap pan reveals it on honest geometry. WIDTH + SLOT ONLY — the
    // strip order and the focus-snap rule are left to the planner; the recovery
    // never fights the pan. Returns true when it took over the retile, false
    // when there was nothing to recover (caller falls through to the normal
    // debounced re-tile).
    #recoverTabSwitchTarget(ws, mon, k, w) {
        const key = String(k);
        // Re-entrancy guard: while the switch window is open, the same target
        // must not trigger recovery twice (a rapid Alt+Tab cycle fires several
        // focus notifies). Cleared when the switch window expires.
        if (this.#tabSwitchTargetKey === key) return false;
        this.#tabSwitchTargetKey = key;

        const dbg = this.#sdBool('debugRetileLog', false);
        const needsRecovery = this.#engineMinimizedKeys.has(key);
        if (dbg) global.log(`tile-DBG tab-switch key=${key} ws=${ws} mon=${mon} engineMin=${needsRecovery}`);
        this.#logEv(`tab-switch ws=${ws} mon=${mon} key=${key} engineMin=${needsRecovery}`);

        if (!needsRecovery) {
            // Nothing to recover: the window is already live. Let the caller's
            // normal debounced focus re-tile run (focus-snap pan included).
            return false;
        }

        // Engine-minimized: recover it through the async un-minimize, exactly
        // like the ghost-click / keyboard focus-neighbor paths.
        this.#markEngineActivation(key); // protect the restore through the async window
        this.#restoreEngineMinimized(key, w);
        const context = this.#activationContext(ws);

        // Muffin processes unminimize asynchronously: a focus notify in the same
        // JS turn can land on a still-minimized window and stall. After a short
        // delay, confirm the window is open and active, and force the re-tile so
        // the focus-snap pan runs on the now-honest frame. A newer activation,
        // ordinary re-tile, or reset makes this delayed intent stale.
        this.#later(150, () => {
            if (!this.#activationContextCurrent(context, ws)) return;
            this.#markEngineActivation(key, false);
            try {
                const live = this.#windowByKey(ws, key);
                if (live && !wu.isMinimized(live)) {
                    const now = global.get_current_time ? global.get_current_time() : 0;
                    if (typeof live.activate === 'function') live.activate(now);
                    else live.focus(now);
                }
            } catch (e) {}
            if (ws !== null && mon !== null && this.#isTilingEnabled(ws) && this.#isScrolling(ws, mon)) {
                this.#retileWorkspaceNow(ws, { forceRecompute: true });
                if (context.retile + 1 === this.#retileRevision(ws)) context.retile++;
            }
        }, 'activation');

        // Re-assert while focus is null and the target is still live (the async
        // un-minimize can drop focus to the stage).
        const reassert = (delay) => this.#later(delay, () => {
            if (!this.#activationContextCurrent(context, ws)) return;
            try {
                if (!this.#focusWindow() && w && !wu.isMinimized(w)) {
                    this.#markEngineActivation(key, false);
                    const now = global.get_current_time ? global.get_current_time() : 0;
                    if (typeof w.activate === 'function') w.activate(now);
                    else w.focus(now);
                }
            } catch (e) {}
        }, 'activation');
        reassert(600);
        reassert(1200);
        return true;
    }

    // v0.752: after an async geometry op (unminimize/snap), re-read the real
    // frame once the WM settles and log it, flagging when it disagrees with
    // what the engine requested. One-shot; never throws.
    #logSettledFrame(key, w, tag) {
        if (!w || !this.#engLog) return;
        try {
            this.#later(1000, () => {
                let fr = null; try { fr = w.get_frame_rect(); } catch (e) {}
                if (fr && Number.isFinite(fr.width)) {
                    const want = this.#lastAppliedByKey[key];
                    const dv = want && Math.abs(Math.round(fr.width) - want.width) > 8 ? ' DIVERGED' : '';
                    this.#logEv(`frame-settle ${tag} key=${key} frame=${Math.round(fr.x)},${Math.round(fr.y)} ` +
                        `${Math.round(fr.width)}x${Math.round(fr.height)} want=${want ? want.width : '?'}${dv}`);
                }
            }, 'restore');
        } catch (e) {}
    }

    // v0.717: unminimize windows matching the persisted strip identities at
    // startup (see start()). Runs before the first retile so hidden ghosts
    // never shrink the planned strip; geometry during the unmap->map hop is
    // suppressed so a stale park width is never learned as a live width.
    #restoreStartupGhosts() {
        const idents = new Set();
        if (this.#state && this.#state.workspaces) {
            for (const wsSt of Object.values(this.#state.workspaces)) {
                if (!wsSt || !wsSt.sides || typeof wsSt.sides !== 'object') continue;
                for (const sd of Object.values(wsSt.sides)) {
                    if (!sd || !sd.monitors || typeof sd.monitors !== 'object') continue;
                    for (const monSt of Object.values(sd.monitors)) {
                        if (!monSt || !Array.isArray(monSt.orderIdent)) continue;
                        for (const id of monSt.orderIdent) if (id) idents.add(id);
                    }
                }
            }
        }
        if (!idents.size) return;
        // v0.743: the unminimized windows come back on the frame Muffin saved
        // at minimize time — which #minimizeEngineWindow had snapped onto the
        // park slot (a copied edge rect, a LIE). #engineMinimizedKeys is empty
        // in a fresh session, so plannerRealized would otherwise read those
        // lies as live widths (the "full-width stack after restarts"). Mark
        // them untrusted until the startup retile (DEBOUNCE_MS away) has
        // re-placed them from an even share.
        const restored = [];
        for (const w of wu.listAllMetaWindows() || []) {
            if (!wu.isMinimized(w)) continue;
            const id = this.#windowIdent(w);
            if (!id || !idents.has(id)) continue;
            const k = String(this.#windowKey(w));
            this.#suppressGeomUntilByKey[k] = Date.now() + SUPPRESS_MS * 3;
            restored.push(k);
            // Use the same asynchronous-restore membership as ghost clicks.
            // Until Muffin maps the window again it remains in the strip and
            // is excluded from width truth; otherwise the first startup plan
            // can temporarily shrink to the surviving windows.
            this.#restoreEngineMinimized(k, w);
        }
        if (!restored.length) return;
        if (!this.#untrustedFrameKeys) this.#untrustedFrameKeys = new Set();
        for (const k of restored) this.#untrustedFrameKeys.add(k);
        for (const k of restored) this.#markUntrustedFrame(k, 900, 'startup');
    }

    // Ghost click: hand the key back — unminimize, focus, and force a retile so
    // the focus rule pans the strip to fully reveal the window ("transit in").
    #onGhostActivate(key) {
        const k = String(key);
        if (this.#sdBool('debugRetileLog', false)) {
            global.log(`tile-DBG ghost-activate key=${k}`);
        }
        let w = null;
        try { w = this.#ghosts ? this.#ghosts.windowOf(k) : null; } catch (e) {}
        if (this.#ghosts) this.#ghosts.destroy(k);
        if (!w) return;
        this.#markEngineActivation(k); // v0.728: protect the restore through the async window
        this.#restoreEngineMinimized(k, w);
        const ws = this.#wsIndex(w);
        const mon = this.#monIndex(w);
        // v0.727 (D): same activate pattern as #focusNeighborPointer —
        // Muffin processes unminimize asynchronously, so a bare focus() in
        // the same JS turn lands on a still-minimized window and stalls
        // (observed race: ghost click left focus on the stage). Short delay
        // first, activate, force the pan, then re-assert while focus is
        // null and the target is still live.
        const context = this.#activationContext(ws);
        this.#later(150, () => {
            if (!this.#activationContextCurrent(context, ws)) return;
            this.#markEngineActivation(k, false);
            try {
                const now = global.get_current_time ? global.get_current_time() : 0;
                if (typeof w.activate === 'function') w.activate(now);
                else w.focus(now);
            } catch (e) {}
            if (ws !== null && mon !== null && this.#isTilingEnabled(ws) && this.#isScrolling(ws, mon)) {
                this.#retileWorkspaceNow(ws, { forceRecompute: true });
                if (context.retile + 1 === this.#retileRevision(ws)) context.retile++;
            }
        }, 'activation');
        const reassert = (delay) => this.#later(delay, () => {
            if (!this.#activationContextCurrent(context, ws)) return;
            try {
                if (!this.#focusWindow() && w && !wu.isMinimized(w)) {
                    this.#markEngineActivation(k, false);
                    const now = global.get_current_time ? global.get_current_time() : 0;
                    if (typeof w.activate === 'function') w.activate(now);
                    else w.focus(now);
                }
            } catch (e) {}
        }, 'activation');
        reassert(600);
        reassert(1200);
    }

    // v0.764 (Phase 2): activate a strip window by KEY — the IPC target of the
    // strip-window-list applet's click (action: activate-window). Same contract
    // as a ghost click (#onGhostActivate): restore-if-parked, focus, and force a
    // re-tile so the focus rule pans the strip to fully reveal the window. The
    // window may be LIVE but off-view (no restore needed) or engine-minimized
    // (restore first). Resolution prefers the command's workspace, then the
    // active workspace, then a full sweep — a click can lag a workspace switch.
    #activateWindowByKey(ws, mon, key) {
        const k = String(key);
        let w = null;
        const tried = [];
        for (const cand of [ws, this.#activeWsIndex()]) {
            if (cand === null || cand === undefined || tried.indexOf(cand) >= 0) continue;
            tried.push(cand);
            w = this.#windowByKey(cand, k);
            if (w) break;
        }
        if (!w) {
            for (const cand of (wu.listAllMetaWindows() || [])) {
                if (String(this.#windowKey(cand)) === k) { w = cand; break; }
            }
        }
        if (!w) {
            this.#logEv(`activate-window key=${k} ws=${ws} mon=${mon} NOT-FOUND`);
            return false;
        }
        const kws = this.#wsIndex(w);
        const kmon = this.#monIndex(w);
        const parked = this.#engineMinimizedKeys.has(k);
        this.#logEv(`activate-window key=${k} ws=${kws} mon=${kmon} parked=${parked}`);
        this.#markEngineActivation(k); // v0.728: protect the restore through the async window
        if (parked) {
            this.#restoreEngineMinimized(k, w);
        }
        const context = this.#activationContext(kws);
        // Muffin processes unminimize asynchronously (parked case), so a bare
        // focus in this turn would land on a still-minimized window and stall.
        // Short delay, activate, force the pan, then re-assert while focus is
        // null and the target is still live (same pattern as #onGhostActivate).
        this.#later(150, () => {
            if (!this.#activationContextCurrent(context, kws)) return;
            this.#markEngineActivation(k, false);
            try {
                const now = global.get_current_time ? global.get_current_time() : 0;
                if (typeof w.activate === 'function') w.activate(now);
                else w.focus(now);
            } catch (e) {}
            if (kws !== null && kmon !== null && this.#isTilingEnabled(kws) && this.#isScrolling(kws, kmon)) {
                this.#retileWorkspaceNow(kws, { forceRecompute: true });
                if (context.retile + 1 === this.#retileRevision(kws)) context.retile++;
            }
        }, 'activation');
        const reassert = (delay) => this.#later(delay, () => {
            if (!this.#activationContextCurrent(context, kws)) return;
            try {
                if (!this.#focusWindow() && w && !wu.isMinimized(w)) {
                    this.#markEngineActivation(k, false);
                    const now = global.get_current_time ? global.get_current_time() : 0;
                    if (typeof w.activate === 'function') w.activate(now);
                    else w.focus(now);
                }
            } catch (e) {}
        }, 'activation');
        reassert(600);
        reassert(1200);
        return true;
    }

    // v0.728: a user restore (taskbar / Alt+Tab) of an engine-minimized window
    // lands AFTER the retile that re-asserted the hide (Muffin's unminimize is
    // async, and no focus event follows the late unminimize — without this the
    // window just stays minimized: "the extension menu is not clickable").
    // Re-check the flag twice; if the window is back, reconcile + stand it in
    // as the activation target and re-flow the strip.
    #armEngineMinRecheck(k) {
        k = String(k);
        if (this.#engineMinRecheckTimers[k] || this.#engineMinRecheckTimers[`${k}:second`]) return;
        const probe = (delay) => {
            this.#engineMinRecheckTimers[k] = this.#later(delay, () => {
                delete this.#engineMinRecheckTimers[k];
                try {
                    const all = wu.listAllMetaWindows() || [];
                    for (const cand of all) {
                        if (String(this.#windowKey(cand)) !== String(k)) continue;
                        if (!wu.isMinimized(cand)) {
                            if (this.#sdBool('debugRetileLog', false)) {
                                global.log(`tile-DBG engine-min escaped key=${k} (user restore)`);
                            }
                            this.#reconcileEngineMinimized();
                            this.#markEngineActivation(k);
                            const ws = this.#wsIndex(cand);
                            if (ws !== null) this.#retileWorkspaceNow(ws, { forceRecompute: true });
                        }
                        break;
                    }
                } catch (e) {}
            }, 'recheck');
        };
        probe(400);
        // Keep the second probe registered too; resetting the whole map here
        // used to orphan the first timer and permit duplicate restore retiles.
        this.#engineMinRecheckTimers[`${k}:second`] = this.#later(700, () => {
            delete this.#engineMinRecheckTimers[`${k}:second`];
            if (!this.#engineMinRecheckTimers[k] && this.#engineMinimizedKeys.has(k)) probe(400);
        }, 'recheck');
    }

    // Engine-minimized windows that left their strip (restored elsewhere, moved,
    // floated away): clear the flag and the ghost once they are not minimized.
    #reconcileEngineMinimized() {        if (!this.#ghosts || !this.#engineMinimizedKeys.size) return;
        const all = wu.listAllMetaWindows() || [];
        for (const k of Array.from(this.#engineMinimizedKeys)) {
            let w = null;
            for (const cand of all) {
                if (String(this.#windowKey(cand)) === k) { w = cand; break; }
            }
            if (w && this.#restoringEngineMinimizedKeys.has(k)) {
                // This is our own asynchronous restore, not an external
                // restore. Finish it without scheduling a competing retile.
                if (!wu.isMinimized(w)) this.#restoreEngineMinimized(k, w);
                continue;
            }
            if (w && this.#minimizingEngineMinimizedKeys.has(k)) {
                // v0.762 (D2): OUR OWN async minimize hop. While it is in
                // flight isMinimized() reads false — that is NOT an external
                // restore: keep the membership (and the ghost) so the window
                // is not misclassified as user-minimized (which would strand
                // its slot as a bare gap), and make sure the bounded probe is
                // armed to resolve the hop. Once the hop lands (the window
                // reports minimized) the membership is honest — drop the
                // pending flag now instead of arming a pointless probe. A
                // window that closed mid-hop (!w) falls through to cleanup.
                if (wu.isMinimized(w)) this.#minimizingEngineMinimizedKeys.delete(k);
                else this.#armMinimizeFollowup(k);
                continue;
            }
            if (!w || !wu.isMinimized(w)) {
                this.#engineMinimizedKeys.delete(k);
                this.#restoringEngineMinimizedKeys.delete(k);
                this.#ghosts.destroy(k);
                // v0.750: EXTERNAL restore (taskbar click, wmctrl, a panel
                // action that un-minimizes without our focus path): the
                // window comes back on the frame #minimizeEngineWindow last
                // snapped it to — possibly a park LIE. Trust nothing from
                // it: filter its frame from the planner (#untrustedFrameKeys
                // — width fallback falls back to an even share) and
                // schedule a settle retile so a plan re-places it NOW, not
                // at the next user event.
                if (w) {
                    if (!this.#untrustedFrameKeys) this.#untrustedFrameKeys = new Set();
                    this.#untrustedFrameKeys.add(k);
                    const wsR = this.#wsIndex(w);
                    if (wsR !== null) this.#scheduleRetile(wsR, 'external-restore');
                }
            }
        }
    }

    // ---------------------------------------------------------------- signals

    #connect(target, name, cb) {
        let id = 0;
        try {
            id = target.connect(name, cb);
        } catch (e) {
            // Muffin signal sets differ from Shell's; a missing signal must not
            // break enable(), it only means that path never fires.
            global.logError(`omarchy-scrolling-tile: no signal '${name}' on object; skipped`);
            return 0;
        }
        this.#connected.push([target, id]);
        return id;
    }

    #connectWindowSignals(w) {
        if (!w || w.window_type !== Meta.WindowType.NORMAL) return;
        const key = String(this.#windowKey(w));
        this.#connect(w, 'unmanaged', () => {
            // v0.765: park the departing identity BEFORE the cleanup below
            // so a recreation (app restart) can carry its slot's rank and
            // explicit width over (see #inheritDepartedIdentity).
            this.#rememberDepartedIdentity(w, key);
            const ws = this.#wsIndex(w);
            const mon = this.#monIndex(w);
            if (ws !== null && mon !== null) {
                const st = this.#monState(ws, mon, false);
                if (st && Array.isArray(st.order) && st.order.indexOf(key) >= 0)
                    st.order = st.order.filter(x => x !== key);
                if (st && st.widths && st.widths[key] !== undefined) delete st.widths[key];
            }
            const wf = this.#state.windowFlags[key];
            if (wf) delete this.#state.windowFlags[key];
            this.#engineMinimizedKeys.delete(key);
            // v0.762 (D2): a closed window also retires any in-flight restore
            // or minimize hop — the probes would prune on their next tick, but
            // the authoritative handler must not leave stale membership.
            this.#restoringEngineMinimizedKeys.delete(key);
            this.#minimizingEngineMinimizedKeys.delete(key);
            if (this.#ghosts) this.#ghosts.destroy(key);
            // v0.719: Muffin clears the workspace of a window DURING destroy,
            // so #wsIndex(w) frequently reads null here (observed: ws=null,
            // mon=1) and the close retile was never scheduled — the strip
            // stayed frozen with a hole where the closed window was. Fall
            // back to scheduling every workspace: a close is rare, and the
            // retile of an untouched workspace exits right away (its plan
            // matches the remembered layout and changes nothing).
            if (ws !== null) this.#scheduleRetile(ws, 'window-unmanaged');
            else {
                const wm = global.workspace_manager;
                const nWs = (wm && wm.get_n_workspaces) ? wm.get_n_workspaces() : 1;
                for (let i = 0; i < nWs; i++) this.#scheduleRetile(i, 'window-unmanaged');
            }
        });
        // Monitor re-assignment without a grab (e.g. Muffin catching up after
        // done_move, or a keyboard move across monitors): reflow both strips.
        this.#connect(w, 'notify::monitor', () => {
            const now = Date.now();
            if ((this.#suppressGeomUntilByKey[key] || 0) > now) return;
            const ws = this.#wsIndex(w);
            const mon = this.#monIndex(w);
            if (ws === null || mon === null) return;
            this.#scheduleRetile(ws, 'monitor-changed');
        });
        this.#connect(w, 'size-changed', () => {
            const now = Date.now();
            if ((this.#suppressGeomUntilByKey[key] || 0) > now) return;
            if (this.#movingWindowKeys.has(key)) return;
            // A live RESIZE grab on a scrolling strip still re-tiles: the grab
            // owns the anchor window (skipped in the apply), the neighbours
            // follow it — that is the push.
            const ws = this.#wsIndex(w);
            const mon = this.#monIndex(w);
            if (ws === null || mon === null) return;
            if (this.#resizingWindowKeys.has(key) && !this.#isScrolling(ws, mon)) return;
            if (!this.#isTilingEnabled(ws)) return;
            this.#scheduleRetile(ws, 'size-changed');
        });
    }

    // ---------------------------------------------------------------- order + widths

    #recordWidthOverride(ws, mon, key, w) {
        const st = this.#monState(ws, mon, true);
        if (!st) return;
        try {
            const fr = w.get_frame_rect();
            if (!fr) return;
            const k = String(key);
            // v0.727 (F): overrides are CELL widths — the planner pads the
            // inner gap out of them when placing (keptCellWidth un-pads
            // realized frames the same way). Recording the raw FRAME width
            // made a window dragged to W come back at W - innerGap and made
            // keyboard resizeStep grow the frame by only one step from the
            // pre-gap baseline. Record frame + innerGap.
            const eg = this.#effectiveGaps(ws);
            const val = Math.max(1, Math.floor(fr.width) + Math.max(0, Math.floor(eg.innerGap || 0)));
            if (st.widths[k] !== val) { st.widths[k] = val; this.#save('scroll-width-override'); }
            // v0.750: a real resize takes OWNERSHIP of the width — it is no
            // longer a stale engine stamp and survives membership rebuilds.
            if (Array.isArray(st.autoWidths)) {
                const i = st.autoWidths.indexOf(k);
                if (i >= 0) { st.autoWidths.splice(i, 1); this.#save('width-ownership'); }
            }
        } catch (e) {}
    }

    // Drop-insert: the point the grab released at decides the slot. The grabbed
    // key takes the position of the window it landed on in the order.
    #dropInsertOrder(ws, mon, key, w) {
        const snap = this.#stripSnapshot(ws, mon);
        if (!snap) return;
        const st = this.#monState(ws, mon, true);
        if (!st) return;
        let order = Array.isArray(st.order) ? st.order.slice() : snap.stripKeys.slice();
        if (order.indexOf(key) < 0) order.push(key);
        const fr = w.get_frame_rect();
        if (fr) {
            const cx = fr.x + fr.width / 2;
            const cy = fr.y + fr.height / 2;
            // Drop targets must be trustworthy. Engine-minimized windows keep a
            // STALE frame rect (wherever they were when minimized), parked
            // windows copy their edge neighbour's rect wholesale (duplicate,
            // off-view targets), and user-minimized windows are not in the
            // snapshot at all. Dropping "onto" any of those re-ordered the
            // strip to a slot the user never aimed at.
            //
            // v0.724 exception — AIM AT WHAT YOU SEE: an engine-minimized
            // window's visible presence is its ghost sliver, so a drop whose
            // center lands on the ghost slice reorders against that window.
            // Parked/off-screen slots have no ghost (nothing visible to aim
            // at) and stay skipped, as before.
            const wa = snap.workArea;
            const parkedSet = new Set((((this.#lastLayout[String(ws)] || Object.create(null))[String(mon)]) || {}).offscreenKeys || []);
            let partnerKey = null;
            for (let i = 0; i < order.length; i++) {
                const k = order[i];
                if (k === key) continue;
                if (this.#engineMinimizedKeys.has(k)) {
                    const gs = this.#ghosts ? this.#ghosts.sliceOf(k) : null;
                    if (!gs) continue; // parked slot: no ghost, not a target
                    if (cx >= gs.x && cx <= gs.x + gs.width && cy >= gs.y && cy <= gs.y + gs.height) {
                        partnerKey = k;
                        order.splice(order.indexOf(key), 1);
                        order.splice(i, 0, key);
                        break;
                    }
                    continue;
                }
                if (parkedSet.has(k)) continue;
                const r = snap.realizedByKey[k];
                if (!r || !Number.isFinite(r.x) || !Number.isFinite(r.y)) continue;
                // Off-view rects are not drop targets: nothing visible to aim at.
                if (r.x + r.width <= wa.x || r.x >= wa.x + wa.width) continue;
                if (cx >= r.x && cx <= r.x + r.width && cy >= r.y && cy <= r.y + r.height) {
                    partnerKey = k;
                    order.splice(order.indexOf(key), 1);
                    order.splice(i, 0, key);
                    break;
                }
            }
        }
        if (String(st.order) !== String(order)) {
            try {
                global.log(`tile-ORDER drop-insert ws=${ws} mon=${mon} key=${key}: ` +
                    `${JSON.stringify(st.order)} -> ${JSON.stringify(order)}`);
            } catch (e) {}
            st.order = order;
            this.#save('scroll-order-changed');
        }
    }

    // ---------------------------------------------------------------- actions

    // Shared neighbour resolution for focus-neighbor and
    // focus-neighbor-pointer: the strip slot next to the focused window,
    // plus its Meta window (null when there is no neighbour in `dir`).
    #neighborTarget(ws, mon, dir) {
        const snap = this.#stripSnapshot(ws, mon);
        if (!snap || snap.focusIndex === null) return null;
        const step = (dir === 'left' || dir === 'prev') ? -1 : 1;
        const idx = snap.focusIndex + step;
        if (idx < 0 || idx >= snap.stripKeys.length) return null;
        const key = snap.stripKeys[idx];
        const w = this.#windowByKey(ws, key);
        if (!w) return null;
        return { key, w };
    }

    #focusNeighbor(ws, mon, dir) {
        const t = this.#neighborTarget(ws, mon, dir);
        if (!t) return false;
        // An engine-minimized neighbor comes back through unminimize +
        // focus + a FORCE retile (pan the strip onto the now-live window):
        // without the forced pan the restored window is still fully off-screen
        // at its park rect, focus drops to hover/desktop, and the next retile
        // re-ghosts it (observed: repeated Super+Left stalled after one step,
        // focus landing on the Cinnamon stage).
        if (this.#engineMinimizedKeys.has(t.key)) {
            this.#restoreEngineMinimized(t.key, t.w);
            this.#markEngineActivation(t.key); // v0.728: stand in during the async restore
            // Same async-unminimize caveat as #focusNeighborPointer: the
            // focus call must wait for Muffin to finish unminimizing or it
            // lands on a still-minimized window and focus dies. The
            // re-asserts cover the same focus-drop-to-stage race (see
            // #focusNeighborPointer).
            const w = t.w;
            const context = this.#activationContext(ws);
            this.#later(150, () => {
                if (!this.#activationContextCurrent(context, ws)) return;
                this.#markEngineActivation(t.key, false);
                try { w.focus(global.get_current_time ? global.get_current_time() : Date.now()); } catch (e) {}
                this.#retileWorkspaceNow(ws, { forceRecompute: true });
                if (context.retile + 1 === this.#retileRevision(ws)) context.retile++;
            }, 'activation');
            const reassert = (delay) => this.#later(delay, () => {
                if (!this.#activationContextCurrent(context, ws)) return;
                try {
                    if (!this.#focusWindow() && w && !wu.isMinimized(w)) {
                        this.#markEngineActivation(t.key, false);
                        w.focus(global.get_current_time ? global.get_current_time() : Date.now());
                    }
                } catch (e) {}
            }, 'activation');
            reassert(600);
            reassert(1200);
            return true;
        }
        this.#markEngineActivation(t.key); // v0.728b: keyboard activation is an activation
        try { t.w.focus(global.get_current_time ? global.get_current_time() : Date.now()); } catch (e) { return false; }
        return true;
    }

    // v0.730: CLICK IS AN ACTIVATION — even when focus never changes.
    // Under focus-follows-mouse the hover onto a live-hang window's visible
    // slice already focused it, so the click that follows produces NO focus
    // notify and the engine (driven by notify::focus-window) is deaf to it:
    // observed as "clicking Brave just activates the UI, the strip never
    // moves". So the press itself is hit-tested against the strip windows'
    // REALIZED frame rects (a live-hang window's slice is inside its frame
    // rect; ghosted windows are skipped — their ghost actor has its own
    // click path). Scope, per the user's copy/paste rule: only a window NOT
    // fully inside the work area activates on click; clicking a fully
    // visible window never moves the arrangement. The activation lands on
    // RELEASE so a title-bar drag (grab in flight) vetoes it — the drop
    // path settles drags with a fresh re-tile instead.
    // v0.744: called from the hyprmon-edge XI2 click relay, NOT the Clutter
    // stage — the stage never sees clicks on client windows, which is exactly
    // where click-activation used to go blind. clickTime is the press's X
    // server time, handed to the edge-column catch so it can collapse against
    // the helper's own focus-edge command for the same physical strip click.
    #onClickActivate(x, y, button, clickTime) {
        this.#pendingClickActivation = null;
        try {
            // v0.743: every early-out below gets a debug line. The silent
            // returns here (coords, monitor, ws gates) are exactly the kind
            // that hid the v0.730 dead path for a whole release — a left
            // click that produces NO log at all is now impossible.
            const dbg0 = this.#sdBool('debugRetileLog', false);
            const btn = Number(button);
            if (btn !== 1) {
                // v0.743: silent by default (right/middle clicks are everywhere),
                // but under debug a non-left press must still leave a trace —
                // otherwise "the click never arrived" and "the click was not
                // left" are indistinguishable in the log.
                if (dbg0) global.log(`tile-DBG click-ignore btn=${btn}`);
                return;
            }
            x = Number(x); y = Number(y);
            if (!Number.isFinite(x) || !Number.isFinite(y)) {
                if (dbg0) global.log(`tile-DBG click-skip btn=${btn} no-coords (${x},${y})`);
                return;
            }

            // v0.731 FIX: Muffin has NO get_monitor_at_point (v0.730 guessed
            // it; the typeof guard resolved every press to null and the whole
            // path died silently). Hit-test the monitor geometries by hand —
            // primary first, exactly as the screen union is built. Dead-space
            // points (gap between differently-sized monitors) fall back to
            // the focused window's monitor.
            const geos = [];
            const nMon = global.display.get_n_monitors ? global.display.get_n_monitors() : 0;
            for (let i = 0; i < nMon; i++) {
                const g = global.display.get_monitor_geometry(i);
                geos.push(g ? { x: g.x, y: g.y, width: g.width, height: g.height } : null);
            }
            let mon = monitorAtPoint(geos, x, y);
            if (mon === null) {
                const fw = this.#focusWindow();
                mon = fw ? this.#monIndex(fw) : null;
            }
            if (mon === null || mon < 0) {
                if (dbg0) global.log(`tile-DBG click-skip at=${Math.round(x)},${Math.round(y)} no-monitor`);
                return;
            }
            const ws = this.#activeWsIndex();
            if (ws === null || !this.#isTilingEnabled(ws) || !this.#isScrolling(ws, mon)) {
                if (dbg0) {
                    global.log(`tile-DBG click-skip at=${Math.round(x)},${Math.round(y)} mon=${mon} ` +
                        `ws=${ws} tiled=${ws !== null ? this.#isTilingEnabled(ws) : '?'} scroll=${ws !== null ? this.#isScrolling(ws, mon) : '?'}`);
                }
                return;
            }

            // From here on the press is on a scrolling monitor with tiling on:
            // every rejection gets a debug line. v0.730's silent early-outs
            // hid the dead get_monitor_at_point path for a whole release —
            // never again.
            const dbg = this.#sdBool('debugRetileLog', false);
            const skip = (why) => {
                if (dbg) global.log(`tile-DBG click-skip ws=${ws} mon=${mon} at=${Math.round(x)},${Math.round(y)} ${why}`);
            };

            // v0.742: EDGE-COLUMN catch (panel row), v0.744: fed by the XI2
            // relay. The hyprmon-edge helper normally swallows edge presses
            // (and suppresses their relay lines), so they never get here.
            // Over the panel rows its InputOnly strip loses input to Muffin's
            // panel window (observed boundary: the panel strut bottom): the
            // press falls onto the panel, unfocuses everything, and the
            // resulting focus-less retile churned the strip. XI2 raw events
            // don't care which window took the press — so if an edge-column
            // press is in the relay, the strip did not swallow it: run the
            // same edge action the helper's focus-edge command triggers. The
            // xt dedup in #focusEdgeMonitor collapses a double (raw-first
            // race). EDGE matches the helper's strip width (default 2).
            const EDGE = 2;
            const mg = geos[mon];
            if (mg) {
                let dir = null;
                if (x >= mg.x && x < mg.x + EDGE) dir = 'W';
                else if (x >= mg.x + mg.width - EDGE && x < mg.x + mg.width) dir = 'E';
                if (dir) {
                    if (dbg) global.log(`tile-DBG click-edge ws=${ws} mon=${mon} at=${Math.round(x)},${Math.round(y)} dir=${dir} xt=${clickTime === null || clickTime === undefined ? '-' : clickTime}`);
                    this.#focusEdgeMonitor(mg.x, dir, mon, clickTime);
                    return;
                }
            }

            const snap = this.#stripSnapshot(ws, mon);
            if (!snap || !snap.stripKeys || !snap.stripKeys.length) { skip('no-strip'); return; }
            const eg = this.#effectiveGaps(ws);
            const workArea = wu.getTilingWorkArea(mon, eg.outerGap);
            if (!workArea) { skip('no-work-area'); return; }

            // Realized frame rects CLIPPED to the clickable area; ghosted
            // (engine-min) windows are hidden there — the park rect is a
            // fake copy of a neighbour's slot, and the ghost actor handles
            // those clicks.
            const usable = wu.getUsableScreenArea(mon); // panel excluded
            const rects = Object.create(null);
            const excl = []; // v0.733 debug: WHY each strip key did not get a rect
            for (const k of snap.stripKeys.map(String)) {
                if (this.#engineMinimizedKeys.has(k)) { excl.push(`${k}:emin`); continue; }
                if (this.#movingWindowKeys.has(k)) { excl.push(`${k}:moving`); continue; }
                if (this.#resizingWindowKeys.has(k)) { excl.push(`${k}:rsz`); continue; }
                const w = snap.winByKey[k];
                if (!w) { excl.push(`${k}:noinstance`); continue; }
                if (wu.isMinimized(w)) { excl.push(`${k}:min`); continue; }
                const r = w.get_frame_rect();
                if (!r) { excl.push(`${k}:noframe`); continue; }
                if (!usable) { excl.push('NO-USABLE-AREA'); break; }
                const x1 = Math.max(r.x, usable.x), y1 = Math.max(r.y, usable.y);
                const x2 = Math.min(r.x + r.width, usable.x + usable.width);
                const y2 = Math.min(r.y + r.height, usable.y + usable.height);
                if (x2 <= x1 || y2 <= y1) {
                    excl.push(`${k}:clip-empty(${r.x},${r.y},${r.width}x${r.height} vs ${usable.x},${usable.y},${usable.width}x${usable.height})`);
                    continue;
                }
                rects[k] = { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
            }
            const key = keyAtPoint(rects, x, y);
            if (key === null) {
                const rf = Object.keys(rects)
                    .map(k => `${k}@${rects[k].x},${rects[k].y} ${rects[k].width}x${rects[k].height}`).join(' | ');
                skip(`hit=none rects=[${rf}] excl=[${excl.join(' ')}] usable=${usable ? usable.x + ',' + usable.y + ' ' + usable.width + 'x' + usable.height : 'null'}`);
                return;
            }
            // fully-visible windows must NOT disturb the layout
            if (rectFullyInWorkArea(rects[key], workArea)) { skip(`key=${key} fully-visible`); return; }
            if (dbg) {
                global.log(`tile-DBG click-pending key=${key} ws=${ws} mon=${mon} ` +
                    `rect=${rects[key].x},${rects[key].y} ${rects[key].width}x${rects[key].height}`);
            }
            this.#pendingClickActivation = { ws, mon, key, pressX: x, pressY: y, at: Date.now() };
        } catch (e) {
            // v0.743: never swallow silently — the empty catch here is the
            // same antipattern that hid the v0.730 dead path for a release.
            if (this.#sdBool('debugRetileLog', false)) {
                global.logError(`tile-DBG click-activate boom: ${e}`);
            }
        }
    }

    #finishClickActivation() {
        const p = this.#pendingClickActivation;
        this.#pendingClickActivation = null;
        if (!p) return;
        const dbg = this.#sdBool('debugRetileLog', false);
        const veto = (why) => {
            if (dbg) global.log(`tile-DBG click-veto key=${p.key} ws=${p.ws} mon=${p.mon} ${why}`);
        };
        if (Date.now() - p.at > 3000) { veto('stale'); return; } // stale
        try {
            const w = this.#windowByKey(p.ws, p.key);
            if (!w) { veto('window-gone'); return; }
            // A drag took the press (title-bar move / resize): its drop or
            // resize-end settles the layout — do not double-handle.
            if (this.#movingWindowKeys.has(p.key) || this.#resizingWindowKeys.has(p.key)) { veto('grab'); return; }
            if (this.#engineMinimizedKeys.has(p.key)) { veto('engine-min'); return; }
            if (wu.isMinimized(w)) { veto('minimized'); return; }
            const eg = this.#effectiveGaps(p.ws);
            const workArea = wu.getTilingWorkArea(p.mon, eg.outerGap);
            const r = w.get_frame_rect();
            if (!workArea || !r) { veto('no-geometry'); return; }
            if (rectFullyInWorkArea(r, workArea)) { veto('now-whole'); return; } // something already fixed it

            if (this.#sdBool('debugRetileLog', false)) {
                global.log(`tile-DBG click-activate key=${p.key} ws=${p.ws} mon=${p.mon} ` +
                    `rect=${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}`);
            }
            // The press already stamped #lastActivateInputAt; re-stamp so the
            // focus rule sees intent, and stand in as the effective focus in
            // case focus has since drifted off the clicked window.
            this.#markEngineActivation(p.key);
            this.#scheduleRetile(p.ws, 'click-activate');

            // Pointer follow-through: the reveal may slide the work-area edge
            // past the cursor (or move the window out from under it) and
            // focus-follows-mouse would hand focus to a neighbour on the next
            // jiggle. Warp onto the visible slice, but only when the window
            // actually moved and this window is still focused.
            const preRect = { x: r.x, y: r.y, width: r.width, height: r.height };
            const key = String(p.key);
            this.#later(PTR_TRANSITION_DELAY_MS, () => {
                try {
                    const fw = this.#focusWindow();
                    if (!fw || String(this.#windowKey(fw)) !== key) return false;
                    const nr = fw.get_frame_rect();
                    if (!nr) return false;
                    if (Math.abs(nr.x - preRect.x) < 4 && Math.abs(nr.y - preRect.y) < 4
                        && Math.abs(nr.width - preRect.width) < 4) return false; // did not move
                    const g = global.display.get_monitor_geometry(p.mon);
                    if (!g) return false;
                    const x1 = Math.max(nr.x, g.x);
                    const y1 = Math.max(nr.y, g.y);
                    const x2 = Math.min(nr.x + nr.width, g.x + g.width);
                    const y2 = Math.min(nr.y + nr.height, g.y + g.height);
                    if (x2 <= x1 || y2 <= y1) return false;
                    // Already under the cursor? nothing to do.
                    if (p.pressX >= x1 && p.pressX < x2 && p.pressY >= y1 && p.pressY < y2) return false;
                    const seat = Clutter.get_default_backend().get_default_seat();
                    if (seat && typeof seat.warp_pointer === 'function') {
                        seat.warp_pointer(Math.floor((x1 + x2) / 2), Math.floor((y1 + y2) / 2));
                        try { if (typeof global.sync_pointer === 'function') global.sync_pointer(); } catch (e2) {}
                    }
                } catch (e) {}
                return false;
            }, 'pointer');
        } catch (e) {}
    }

    // "Transition into" the neighbour (plain Super+Left/Right): activate —
    // raise+focus, the click-equivalent — and, once the focus retile has
    // settled, warp the pointer onto the window's visible slice. Under
    // focus-follows-mouse a bare w.focus() is fragile: the first pointer move
    // snaps focus back to the window under the cursor. Warping makes the
    // transition real and re-fires the extension's hover/enter paths as if the
    // user had moved there. No synthetic button event — a click could hit
    // controls inside the app; pointer+activate is the side-effect-free
    // equivalent.
    #focusNeighborPointer(ws, mon, dir) {
        const t = this.#neighborTarget(ws, mon, dir);
        if (!t) return false;
        this.#markEngineActivation(t.key); // v0.728b: this is an activation, not a hover
        // Ghosted target: unminimize, then ACTIVATE — a bare w.focus() after
        // unminimize does not stick under focus-follows-mouse (which is why
        // the ghost-click routine, designed for a real click ON the window's
        // band, fails from the keyboard) — and force a retile so the strip
        // pans the now-live, focused window on-screen. Without the forced pan
        // the restored window sits fully off-screen at its park rect, focus
        // drops to hover/desktop and the next retile re-ghosts it.
        if (this.#engineMinimizedKeys.has(t.key)) {
            this.#restoreEngineMinimized(t.key, t.w);
            // Muffin processes unminimize asynchronously: activating the
            // window in the SAME JS turn lands on a still-minimized window,
            // clears focus (get_focus_window -> null, the Cinnamon stage
            // under getwindowfocus) and the transition stalls. A short delay
            // first — verified against plain X map+activate timing, which
            // only stops sticking with no gap at all.
            const w = t.w;
            const context = this.#activationContext(ws);
            this.#later(150, () => {
                if (!this.#activationContextCurrent(context, ws)) return;
                this.#markEngineActivation(t.key, false);
                try {
                    const now = global.get_current_time ? global.get_current_time() : 0;
                    if (typeof w.activate === 'function') w.activate(now);
                    else w.focus(now);
                } catch (e) {}
                this.#retileWorkspaceNow(ws, { forceRecompute: true });
                if (context.retile + 1 === this.#retileRevision(ws)) context.retile++;
            }, 'activation');
            // The forced retile re-ghosts (minimizes) off-view strip windows,
            // and Muffin can drop focus to the stage while processing the
            // unminimize + those minimizes together (observed: focus was the
            // restored window at +150ms, gone at +400ms, with mouse-mode
            // focus picking up whatever the pointer lands on next — repeated
            // Super+Left/Right stalled one step later each time). Re-assert
            // while focus is null and the target is still live: a real user
            // focus (any window focused) is never overridden.
            const reassert = (delay) => this.#later(delay, () => {
                if (!this.#activationContextCurrent(context, ws)) return;
                try {
                    if (!this.#focusWindow() && w && !wu.isMinimized(w)) {
                        this.#markEngineActivation(t.key, false);
                        const now = global.get_current_time ? global.get_current_time() : 0;
                        if (typeof w.activate === 'function') w.activate(now);
                        else w.focus(now);
                    }
                } catch (e) {}
            }, 'activation');
            reassert(600);
            reassert(1200);
        } else {
            try {
                const now = global.get_current_time ? global.get_current_time() : 0;
                if (typeof t.w.activate === 'function') t.w.activate(now);
                else t.w.focus(now);
            } catch (e) { return false; }
        }

        const key = String(t.key);
        this.#later(PTR_TRANSITION_DELAY_MS, () => {
            try {
                // Transition only while this window is still focused — the
                // user may have grabbed the mouse or focused something else.
                const fw = this.#focusWindow();
                if (!fw || String(this.#windowKey(fw)) !== key) return false;
                const r = fw.get_frame_rect();
                const g = global.display.get_monitor_geometry(mon);
                if (!r || !g) return false;
                // Center of the VISIBLE slice: a peeking/parked window stays
                // hoverable instead of pulling the pointer off-screen.
                const x1 = Math.max(r.x, g.x);
                const y1 = Math.max(r.y, g.y);
                const x2 = Math.min(r.x + r.width, g.x + g.width);
                const y2 = Math.min(r.y + r.height, g.y + g.height);
                if (x2 <= x1 || y2 <= y1) return false;
                // Warp via the Clutter seat — the pointerTracker idiom.
                // (global.sync_pointer() takes no position; it only re-syncs
                // Cinnamon's cached pointer state, so call it bare afterwards.)
                const seat = Clutter.get_default_backend().get_default_seat();
                if (seat && typeof seat.warp_pointer === 'function') {
                    seat.warp_pointer(Math.floor((x1 + x2) / 2), Math.floor((y1 + y2) / 2));
                    try { if (typeof global.sync_pointer === 'function') global.sync_pointer(); } catch (e2) {}
                }
            } catch (e) {}
            return false;
        }, 'pointer');
        return true;
    }

    // Edge-click focus for the hyprmon-edge C helper: a click on a monitor's
    // edge strip arrives as a focus-edge command (dir W/E, monitorX = the
    // clicked monitor's x origin). Same monitor as the focus: step the strip
    // one window toward the edge. Another monitor: activate the managed
    // window closest to the clicked edge. Mirrors hyprmon's #focusEdgeMonitor
    // with this fork's landing-rule membership (not Muffin's stored monitor).
    // v0.744: xt = X server time of the press (focus-edge command) or of the
    // relayed raw press (edge-column catch). One physical strip click can
    // reach the engine through BOTH paths (raw events can be queued before
    // the strip's core ButtonPress reaches the helper); both carry the
    // identical server time, so the first one acts and the exact-match
    // duplicate in #recentEdgeXt is dropped.
    #focusEdgeMonitor(monitorX, dir, monitorHint, xt) {
        const d = String(dir || '').toUpperCase();
        if (d !== 'W' && d !== 'E') return;

        const xtN = Number(xt);
        if (Number.isFinite(xtN) && xtN !== 0) {
            const now = Date.now();
            if (this.#recentEdgeXt.some(e => e.xt === xtN && now - e.at < 3000)) {
                if (this.#sdBool('debugRetileLog', false))
                    global.log(`tile-DBG edge-dedup xt=${xtN} dir=${d} monitorX=${monitorX}`);
                return;
            }
            this.#recentEdgeXt.push({ xt: xtN, at: now });
            if (this.#recentEdgeXt.length > 16) this.#recentEdgeXt.shift();
        }

        const ws = this.#activeWsIndex();
        // Gate: edge clicks only act while tiling is enabled. The helper also
        // unmaps its strips via hooks/edge-state; this is defense in depth.
        if (!this.#isTilingEnabled(ws)) return;

        // Resolve the clicked monitor: exact origin match first (the helper
        // sends each monitor's x), then containment as a fallback. The hint
        // arrives null when the command omits it — Number(null) === 0 must
        // NOT become a real monitor index (same trap as #parseWorkspaceIndex).
        let monIndex = null;
        const hint = (monitorHint === null || monitorHint === undefined) ? NaN : Number(monitorHint);
        if (Number.isFinite(hint) && hint >= 0) {
            monIndex = Math.floor(hint);
        } else if (Number.isFinite(Number(monitorX))) {
            const mx = Number(monitorX);
            const nMon = global.display.get_n_monitors();
            for (let i = 0; i < nMon; i++) {
                try {
                    const g = global.display.get_monitor_geometry(i);
                    if (g && g.x === mx) { monIndex = i; break; }
                } catch (e) {}
            }
            if (monIndex === null) {
                for (let i = 0; i < nMon; i++) {
                    try {
                        const g = global.display.get_monitor_geometry(i);
                        if (!g) continue;
                        if (mx >= g.x && mx < g.x + g.width) { monIndex = i; break; }
                    } catch (e) {}
                }
            }
        }
        if (monIndex === null) return;

        const focused = this.#focusWindow();
        if (focused && this.#monitorOfWindow(focused) === monIndex) {
            this.#focusNeighbor(ws, monIndex, d === 'W' ? 'left' : 'right');
            return;
        }

        // Cross-monitor: the managed window closest to the clicked edge.
        // Minimized windows are skipped (hyprmon's candidate-list behavior);
        // engine-minimized restore lives in the same-monitor step path.
        const wins = (wu.listAllMetaWindows() || []).filter(w => {
            if (!wu.isWindowTileable(w)) return false;
            if (this.#wsIndex(w) !== ws) return false;
            if (this.#isUserFloating(w) || this.#matchesRule(w)) return false;
            return this.#monitorOfWindow(w) === monIndex;
        });
        let best = null;
        let bestScore = Infinity;
        for (const w of wins) {
            let r = null;
            try { r = w.get_frame_rect(); } catch (e) {}
            if (!r) continue;
            const score = (d === 'W') ? r.x : (r.x + r.width);
            if (score < bestScore) { best = w; bestScore = score; }
        }
        if (!best) return;
        this.#markEngineActivation(this.#windowKey(best)); // v0.728b: edge-strip click is an activation
        try {
            best.focus(global.get_current_time ? global.get_current_time() : Date.now());
        } catch (e) {}
    }

    #swapNeighbor(ws, mon, dir) {
        let snap = this.#stripSnapshot(ws, mon);
        if (this.#stripGeometryCorrupt(snap)) {
            // v0.720 self-heal: force retile once, retry with fresh rects.
            this.#retileWorkspaceNow(ws, { forceRecompute: true });
            snap = this.#stripSnapshot(ws, mon);
        }
        if (!snap || snap.focusIndex === null) return false;
        const step = (dir === 'left' || dir === 'prev') ? -1 : 1;
        const idx = snap.focusIndex + step;
        if (idx < 0 || idx >= snap.stripKeys.length) return false;
        const st = this.#monState(ws, mon, true);
        if (!st) return false;
        const order = Array.isArray(st.order) && st.order.length ? st.order.slice() : snap.stripKeys.slice();
        const a = order.indexOf(snap.stripKeys[snap.focusIndex]);
        const b = order.indexOf(snap.stripKeys[idx]);
        if (a < 0 || b < 0) return false;
        const tmp = order[a]; order[a] = order[b]; order[b] = tmp;
        try {
            global.log(`tile-ORDER swap ws=${ws} mon=${mon} focus=${snap.stripKeys[snap.focusIndex]} ` +
                `dir=${dir}: ${JSON.stringify(order)}`);
        } catch (e) {}
        st.order = order;
        this.#save('scroll-order-changed');
        this.#retileWorkspaceNow(ws, { forceRecompute: true });
        return true;
    }

    // Keyboard resize in strip mode = width override, no re-pan (the reveal
    // promise generalized): fill as it is, change only widths.
    #resizeStep(ws, mon, sign) {
        let snap = this.#stripSnapshot(ws, mon);
        if (this.#stripGeometryCorrupt(snap)) {
            // v0.720 self-heal: force retile once, retry with fresh rects.
            this.#retileWorkspaceNow(ws, { forceRecompute: true });
            snap = this.#stripSnapshot(ws, mon);
        }
        if (!snap || snap.focusIndex === null) return false;
        const key = snap.stripKeys[snap.focusIndex];
        const st = this.#monState(ws, mon, true);
        if (!st) return false;
        const step = Math.max(1, Math.floor(this.#sdNum('resizeStepPx', 8)));
        const minW = this.#getMinTileSizePx();
        const r = snap.realizedByKey[key];
        if (!r) return false;
        let cur = (st.widths[key] && Number(st.widths[key])) || r.width;
        const next = Math.max(minW, Math.floor(cur + sign * step));
        if (next === st.widths[key]) return false;
        st.widths[key] = next;
        this.#save('scroll-width-override');
        // v0.750: keyboard resize takes ownership (no longer an auto stamp).
        if (Array.isArray(st.autoWidths)) {
            const i = st.autoWidths.indexOf(String(key));
            if (i >= 0) st.autoWidths.splice(i, 1);
        }
        this.#retileWorkspaceNow(ws, { forceRecompute: true, holdAnchor: true });
        return true;
    }

    #openTerminal() {
        const cmd = this.#sdStr('terminalCommand', 'gnome-terminal');
        if (!cmd) return false;
        try {
            GLib.spawn_command_line_async(cmd);
            return true;
        } catch (e) {
            this.#notify(`open-terminal failed: ${e}`);
            return false;
        }
    }

    #toggleTiling(ws, persist) {
        const st = this.#wsState(ws, true);
        if (!st) return false;
        st.enabled = !this.#isTilingEnabled(ws);
        if (persist) this.#save('tiling-toggle');
        this.#scheduleRetile(ws, 'tiling-toggle');
        // Visibility: tiling OFF freezes every window where it stands —
        // without a notice the freeze later reads as a layout bug (observed:
        // odd Super+T presses, then "youtube stays at 50%" reports).
        this.#notify(`Tiling ${st.enabled ? 'ON' : 'OFF'} — workspace ${ws + 1}`);
        this.#logEv(`toggle-tiling ws=${ws} -> ${st.enabled ? 'on' : 'off'}`);
        return true;
    }

    #toggleGaps(ws, persist) {
        if (!this.#isTilingEnabled(ws)) return false;
        const st = this.#wsState(ws, true);
        if (!st) return false;
        st.gapsDisabled = !st.gapsDisabled;
        if (persist) this.#save('gaps-toggle');
        this.#scheduleRetile(ws, 'gaps-toggle');
        return true;
    }

    #toggleScrolling(ws, mon, persist) {
        const st = this.#monState(ws, mon, true);
        if (!st) return false;
        st.scrolling = !this.#isScrolling(ws, mon);
        if (persist) this.#save('scrolling-toggle');
        this.#scheduleRetile(ws, 'scrolling-toggle');
        this.#notify(`Scrolling ${st.scrolling ? 'ON' : 'OFF'} — monitor ${mon + 1}`);
        this.#logEv(`toggle-scrolling ws=${ws} mon=${mon} -> ${st.scrolling ? 'on' : 'off'}`);
        return true;
    }

    #toggleFloatFocused() {
        const w = this.#focusWindow();
        if (!w) return false;
        const key = String(this.#windowKey(w));
        const wf = this.#state.windowFlags[key] || {};
        wf.floating = !wf.floating;
        this.#state.windowFlags[key] = wf;
        this.#save('float-toggle');
        const ws = this.#wsIndex(w);
        if (ws !== null) this.#scheduleRetile(ws, 'float-toggle');
        return true;
    }

    #defloatAllWindows() {
        this.#state.windowFlags = Object.create(null);
        this.#save('defloat-all');
        this.#scheduleRetile(this.#activeWsIndex(), 'defloat-all');
        return true;
    }

    // v0.773: Super+F fullscreen toggle — Muffin's native state, never a fake
    // resize. Muffin applies the state change synchronously, so the debounced
    // retile below sees the final membership: the window drops out of the
    // strip while fullscreen (the tileable gate skips fullscreen windows; the
    // pure-shrink guard keeps orderIdent intact) and the other tiles pack
    // around it. Coming back, the returning window re-merges by its persisted
    // identity rank — it lands back in its old slot at its learned width, so
    // "normal size" is the strip tile it had before.
    #toggleFullscreenFocused() {
        const w = this.#focusWindow();
        if (!w) return false;
        const wasFullscreen = wu.isFullscreen(w);
        // Muffin 6.6 REMOVED MetaWindow.toggle_fullscreen() (verified against
        // the 6.6.3 Meta-0 typelib: only make_fullscreen / unmake_fullscreen /
        // is_fullscreen remain — the typelib string hits are the keybinding
        // action enum). Branch on the current state; older builds that still
        // expose toggle_fullscreen keep working via the fallback.
        let fn = null;
        if (wasFullscreen) {
            if (typeof w.unmake_fullscreen === 'function') fn = 'unmake_fullscreen';
            else if (typeof w.toggle_fullscreen === 'function') fn = 'toggle_fullscreen';
        } else {
            if (typeof w.make_fullscreen === 'function') fn = 'make_fullscreen';
            else if (typeof w.toggle_fullscreen === 'function') fn = 'toggle_fullscreen';
        }
        if (!fn) return false;
        try {
            w[fn]();
        } catch (e) {
            global.logError(`tile: toggle-fullscreen failed: ${e}`);
            return false;
        }
        const key = String(this.#windowKey(w));
        const ws = this.#wsIndex(w);
        this.#logEv(`toggle-fullscreen key=${key} was=${wasFullscreen ? 'on' : 'off'} ws=${ws}`);
        if (ws !== null) this.#scheduleRetile(ws, 'fullscreen-toggle');
        return true;
    }

    #resetLayout(ws) {
        this.#logEv(`reset-layout ws=${ws}`);
        // Capture the pending activation target BEFORE the invalidation sweep
        // below clears it: when focus cannot be attributed it is the only
        // remaining signal for which monitor the reset belongs to.
        const pendingTarget = this.#activeTargetKey();
        // Invalidate every delayed intent before changing state. In
        // particular, an old ghost/neighbor activation must not retile the
        // freshly reset strip or restore a stale activation target.
        this.#activationSequence++;
        this.#clearActivationTarget();
        this.#lastActivateInputAt = 0;
        this.#tabSwitchPendingUntil = 0;
        this.#tabSwitchTargetKey = null;
        this.#pendingClickActivation = null;
        this.#cancelEngineMinRechecks();
        this.#cancelRestoreFollowups();
        this.#cancelMinimizeFollowups();
        for (const group of ['activation', 'recheck', 'pointer', 'startup', 'reset'])
            this.#cancelTimerGroup(group);
        this.#cancelScheduledRetile(ws);
        this.#clearUntrustedFrames();

        // v0.761: SCOPED RESET. Shift+Super+R clears the arrangement of the
        // FOCUSED window's monitor only — its widths, settled
        // slots and pan memory. Other monitors keep their widths
        // untouched (user decision: reset must not reach across monitors).
        // order/orderIdent stay preserved everywhere, as before.
        // Focus attribution chain: (1) the focused window when it lives on
        // this workspace; (2) the pending activation target, when it resolves
        // on this workspace (a click can mark a window while Muffin still
        // reports the previous focus); (3) otherwise fall back to the legacy
        // all-monitors sweep — when focus cannot be attributed there is no
        // signal for WHICH monitor the user meant, and over-clearing beats
        // silently leaving a broken strip.
        let focusMon = null;
        const fw = this.#focusWindow();
        if (fw) {
            try { if (this.#wsIndex(fw) === ws) focusMon = this.#monIndex(fw); } catch (e) {}
        }
        if (focusMon === null && pendingTarget) {
            for (const w of wu.listAllMetaWindows() || []) {
                try {
                    if (String(this.#windowKey(w)) !== pendingTarget) continue;
                    if (this.#wsIndex(w) === ws) { focusMon = this.#monIndex(w); break; }
                } catch (e) {}
            }
        }
        const scoped = focusMon !== null;

        const nMon = global.display.get_n_monitors();
        const st = this.#wsState(ws, true);
        if (st && st.sides) {
            const clearArrangement = (mon) => {
                if (!mon || typeof mon !== 'object') return;
                // The user's strip order is arrangement memory too, but it is
                // explicitly preserved across Shift+Super+R. Everything else
                // that can pin a width, settled slot or old pan is cleared,
                // including entries for monitors no longer connected.
                mon.settledOrder = null;
                mon.widths = Object.create(null);
                mon.autoWidths = [];
                // Per-monitor scrolling preference and order/orderIdent are
                // deliberately preserved.
            };
            const primary = st.sides['0'];
            if (primary) {
                const monitors = primary.monitors || (primary.monitors = Object.create(null));
                if (scoped) {
                    clearArrangement(this.#monState(ws, focusMon, true));
                } else {
                    const monitorKeys = new Set();
                    for (let i = 0; i < nMon; i++) monitorKeys.add(String(i));
                    for (const mk of Object.keys(monitors)) {
                        const i = Number(mk);
                        if (Number.isInteger(i) && i >= 0) monitorKeys.add(String(i));
                    }
                    for (const mk of monitorKeys) clearArrangement(this.#monState(ws, Number(mk), true));
                }
            }
            // Sideviews can retain monitors that are not in side "0". Clear
            // the focused monitor there too (scoped), or every monitor
            // (unattributable-focus fallback), not just the runtime side.
            for (const [sideKey, side] of Object.entries(st.sides)) {
                if (sideKey === '0' || !side || !side.monitors || typeof side.monitors !== 'object') continue;
                for (const [mk, mon] of Object.entries(side.monitors)) {
                    if (scoped && Number(mk) !== focusMon) continue;
                    clearArrangement(mon);
                }
            }
        }

        // Bring engine-minimized strip windows back without dropping their
        // membership before Muffin finishes the asynchronous unmap->map hop.
        // Their old frames remain untrusted until the reset plan replaces them.
        const restored = new Set();
        for (const w of wu.listAllMetaWindows() || []) {
            let k = null;
            try { k = String(this.#windowKey(w)); } catch (e) {}
            if (!k || (!this.#engineMinimizedKeys.has(k) && !this.#restoringEngineMinimizedKeys.has(k))) continue;
            restored.add(k);
            this.#markUntrustedFrame(k, 600, 'reset');
            this.#restoreEngineMinimized(k, w);
        }
        for (const k of Array.from(this.#engineMinimizedKeys)) {
            if (restored.has(k)) continue;
            this.#engineMinimizedKeys.delete(k);
            this.#restoringEngineMinimizedKeys.delete(k);
        }
        if (this.#ghosts) this.#ghosts.destroyAll();

        delete this.#lastLayout[String(ws)];
        if (scoped) {
            // Pan memory is per-monitor (#scrollOffsets: ws -> mon -> offset):
            // drop ONLY the reset monitor's entry, keep the others.
            if (this.#scrollOffsets[String(ws)]) delete this.#scrollOffsets[String(ws)][String(focusMon)];
        } else {
            delete this.#scrollOffsets[String(ws)];
        }
        this.#save('workspace-reset');
        // v0.760: the pan memory just went with #scrollOffsets — tell the
        // planner its prevOffset is a ghost so the focus-hold pass stands down
        // (it would otherwise pin the strip to offset 0 and strand the focus).
        // v0.761: a SCOPED reset rebuilds ONLY the reset monitor's widths;
        // untouched monitors keep their engine stamps and layouts (they do get
        // one re-pan from the shared forceRecompute — their pan entries are
        // rewritten by the retile — but no state is cleared).
        this.#retileWorkspaceNow(ws, scoped
            ? { forceRecompute: true, rebuildMonitors: new Set([focusMon]), untrustedPrevOffset: true }
            : { forceRecompute: true, rebuildWidths: true, untrustedPrevOffset: true });
        return true;
    }

    // v0.743: PLANNER-FACING realized table. Engine-minimized windows carry
    // park-lie frames: #minimizeEngineWindow snaps a window onto its slot
    // before hiding it, and a parked slot's rect is a COPIED edge rect — a
    // fake position/size. Reading those back (the old behavior) fed the
    // planners lies: every window looked full-width, nothing fit 2-up,
    // everything parked onto one edge rect and the fake frames fed themselves
    // back (the degenerate `rects {4@1938 5@1938 6@1938}` plans). Planners
    // (scroll layout, reveal-edge) now see NO frame for
    // engine-minimized keys — learned overrides still win for them, otherwise
    // they fall back to an even share. Keys whose frame was restored from a
    // park lie (#untrustedFrameKeys: reset-layout / startup restore) are
    // filtered the same way until a settle retile re-places them. The gate,
    // the focus snap side and the drop-target hit-tests keep the raw table.
    #plannerRealizedFor(snap) {
        const out = Object.create(null);
        if (!snap || !Array.isArray(snap.stripKeys)) return out;
        const raw = snap.realizedByKey;
        if (!raw) return out;
        for (const k of snap.stripKeys) {
            if (this.#engineMinimizedKeys.has(k) || this.#restoringEngineMinimizedKeys.has(k)) continue;
            if (this.#untrustedFrameKeys && this.#untrustedFrameKeys.has(k)) continue;
            const r = raw[k];
            if (r && Number.isFinite(r.width) && r.width > 0) out[k] = r;
        }
        return out;
    }

    // v0.752: WIDTH TRUTH PASS. An AUTO-stamped cell width must describe the
    // window's real frame; when it does not, the frame wins. Guards against
    // re-learning LIES: engine-minimized windows (park lie), untrusted
    // frames, and ECHO frames — a frame whose width equals the rect the
    // engine itself snapped last time is not independent evidence, re-stamping
    // it would lock in every clamped plan output (the ratchet). v0.763: the
    // echo guard is WIDTH-only — a pan moves the window (x changes) without
    // telling us anything new about its width, so requiring the x to match
    // too let every panned echo through as "independent evidence". And a
    // window inside the async minimize hop (#minimizingEngineMinimizedKeys,
    // the D2 pending set) carries a transitional frame — the park snap or a
    // Muffin clamp of our own plan — which is never evidence either; reading
    // it is what ping-ponged the table 310<->933 within 36ms (engine.log
    // 12-21 10:09). USER widths (from a resize grab) are authoritative and
    // never re-derived here — a user resize already re-stamps them at grab end.
    #reconcileAutoWidths(ws, mon, snap) {
        const st = snap.monSt;
        if (!st || !st.widths) return false;
        const auto = Array.isArray(st.autoWidths) ? st.autoWidths : [];
        const gap = Math.max(0, Math.floor(snap.innerGap || 0));
        let touched = false;
        for (const k of snap.stripKeys) {
            const cur = st.widths[k];
            if (cur === undefined || !Number.isFinite(Number(cur))) continue;
            if (auto.indexOf(k) < 0) continue; // USER stamp — authoritative
            if (this.#engineMinimizedKeys.has(k) || this.#restoringEngineMinimizedKeys.has(k)
                || this.#minimizingEngineMinimizedKeys.has(k)) continue;
            if (this.#untrustedFrameKeys && this.#untrustedFrameKeys.has(k)) continue;
            const w = snap.winByKey[k];
            if (!w || wu.isMinimized(w)) continue;
            let fr = null;
            try { fr = w.get_frame_rect(); } catch (e) {}
            if (!fr || !Number.isFinite(fr.width) || fr.width <= 0) continue;
            const applied = this.#lastAppliedByKey[k];
            if (applied && Math.abs(fr.width - applied.width) <= 4) continue; // engine echo
            const honest = Math.floor(fr.width) + gap;
            if (Math.abs(honest - Number(cur)) <= 24) continue; // tolerance
            st.widths[k] = honest;
            if (this.#engLog)
                this.#logEv(`width-truth ws=${ws} mon=${mon} key=${k} table=${Math.round(Number(cur))} frame=${honest}`);
            if (this.#sdBool('debugRetileLog', false))
                global.log(`tile-DBG width-truth ws=${ws} mon=${mon} key=${k} table=${Math.round(Number(cur))} -> frame+gap=${honest}`);
            touched = true;
        }
        return touched;
    }

    // v0.752: record what the engine itself snapped a window onto — the
    // width-truth pass treats a frame matching this as an ECHO (our own
    // number echoed back), never as independent evidence.
    #noteApplied(key, rect) {
        if (!rect || !Number.isFinite(rect.x) || !Number.isFinite(rect.width)) return;
        this.#lastAppliedByKey[String(key)] = { x: Math.round(rect.x), width: Math.round(rect.width) };
    }

    // v0.752: clamp a PARK slot fully into the work area. Park slots are
    // strip-track positions; off-view ones can compute left of the work area
    // (onto the neighbour) or hanging past this monitor's edge. The clamp
    // keeps the edge that touches the view (a right-parked slot keeps its
    // right edge at the view edge), so the ghost-clone crop stays aligned.
    #clampSlotIntoWorkArea(rect, wa) {
        if (!rect || !wa) return rect;
        const waL = Math.floor(wa.x), waR = Math.floor(wa.x + wa.width);
        let x = Math.round(rect.x), wid = Math.round(rect.width);
        if (wid > waR - waL) wid = waR - waL;
        if (wid < 1) wid = 1;
        if (x + wid > waR) x = waR - wid;
        if (x < waL) x = waL;
        return { x, y: rect.y, width: wid, height: rect.height };
    }

    #revealEdge(ws, mon) {
        ws = (ws === null || ws === undefined) ? this.#activeWsIndex() : Number(ws);
        let snap = this.#stripSnapshot(ws, mon);
        if (this.#stripGeometryCorrupt(snap)) {
            // v0.720 self-heal: force retile once, retry with fresh rects.
            this.#retileWorkspaceNow(ws, { forceRecompute: true });
            snap = this.#stripSnapshot(ws, mon);
        }
        if (!snap) { this.#notify('Reveal edge: no strip windows on this monitor'); return false; }

        const maxPx = Math.max(1, Math.floor(this.#sdNum('revealEdgeMaxShrinkPx', 90)));
        const sides = this.#overflowSides(mon);
        const plan = computeRevealEdgeShrink({
            winKeys: snap.stripKeys,
            workArea: snap.workArea,
            columns: this.#getScrollingColumns(),
            innerGap: snap.innerGap,
            minWidth: this.#getMinTileSizePx(),
            widthOverrides: snap.widthOverrides,
            // v0.743: planner-facing table — engine-minimized park-lie frames
            // must not seed the shrink math either.
            realizedByKey: this.#plannerRealizedFor(snap),
            offset: snap.prevOffset,
            maxShrinkPx: maxPx,
            parkLeft: sides.parkLeft,
            parkRight: sides.parkRight,
        });

        if (!plan.qualifies) {
            this.#notify(`Reveal edge: ${plan.reason || 'no qualifying shrink'}`);
            return false;
        }

        const st = this.#monState(ws, mon, true);
        if (!st) return false;
        for (const y of plan.yields) {
            st.widths[y.key] = y.to;
            // v0.750: a reveal yield is an ENGINE-chosen shrink — an auto
            // stamp, pruned by a membership rebuild like a park stamp.
            if (!Array.isArray(st.autoWidths)) st.autoWidths = [];
            if (st.autoWidths.indexOf(String(y.key)) < 0) st.autoWidths.push(String(y.key));
        }
        this.#save('reveal-edge');
        this.#perfStats.revealApplies++;
        // The reveal must hold the pan so the band region it opens stays at
        // the edge; only the widths change.
        this.#retileWorkspaceNow(ws, { forceRecompute: true, holdAnchor: true });
        return true;
    }

    // ---------------------------------------------------------------- diagnostics

    #workspaceStatusSummary(ws) {
        const st = this.#wsState(ws, false);
        const nMon = global.display.get_n_monitors();
        const scrollingMonitors = [];
        for (let m = 0; m < nMon; m++) if (this.#isScrolling(ws, m)) scrollingMonitors.push(m + 1);
        return {
            workspace: ws + 1,
            tilingEnabled: !!this.#isTilingEnabled(ws),
            gapsEnabled: !this.#isGapsDisabled(ws),
            opacityEnabled: true,
            scrollingEnabled: scrollingMonitors.length > 0,
            scrollingMonitors,
            activeSide: 1,
            knownSides: [1],
        };
    }

    #buildStatusSnapshot() {
        const ws = this.#activeWsIndex();
        const byWs = Object.create(null);
        for (const k in (this.#state.workspaces || Object.create(null))) {
            const n = parseInt(k, 10);
            if (Number.isFinite(n) && n >= 0) byWs[String(n + 1)] = this.#workspaceStatusSummary(n);
        }
        return {
            schema: 'hyprmon.external.status.v1',
            ts: Date.now(),
            activeWorkspace: ws + 1,
            outerGapPx: Math.max(0, Math.floor(this.#sdNum('outerGap', 0))),
            ghosts: this.#ghosts ? this.#ghosts.count : 0,
            engineMinimized: Array.from(this.#engineMinimizedKeys),
            active: this.#workspaceStatusSummary(ws),
            workspaces: byWs,
        };
    }

    // v0.764 (Phase 2): strip-order mirror for the strip-window-list applet.
    // One entry per monitor, windows in STRIP order — the same canonical
    // membership #stripSnapshot drives the planner with (order / settledOrder /
    // orderIdent / live-x tiers included). `parked` marks engine-minimized
    // slots (the applet dims them in place); user-minimized windows are absent
    // — they are out of the strip until restored. The ExternalHooks writer
    // content-gates this snapshot, so identical orders never rewrite the file.
    #buildTileOrderSnapshot() {
        const ws = this.#activeWsIndex();
        if (ws === null || ws === undefined) return null;
        const nMon = global.display.get_n_monitors ? global.display.get_n_monitors() : 0;
        const monitors = [];
        for (let m = 0; m < nMon; m++) {
            const snap = this.#stripSnapshot(ws, m);
            if (!snap) continue;
            const windows = [];
            for (const k of snap.stripKeys) {
                const w = snap.winByKey[k];
                if (!w) continue;
                let title = '';
                let wmClass = '';
                let xid = null;
                try { title = String((w.get_title && w.get_title()) || ''); } catch (e) {}
                try { wmClass = String((w.get_wm_class && w.get_wm_class()) || ''); } catch (e) {}
                // Muffin 6.6 exposes no X window id (see #windowIdent) — the
                // field stays null; the strip `key` is the activation handle.
                try { if (typeof w.get_xwindow === 'function') xid = w.get_xwindow(); } catch (e) {}
                windows.push({
                    key: String(k),
                    xid,
                    title,
                    wmClass,
                    parked: this.#engineMinimizedKeys.has(String(k)),
                });
            }
            monitors.push({ monitor: m, windows });
        }
        return { workspace: ws + 1, monitors };
    }

    #dumpGeometryDebug() {
        const ws = this.#activeWsIndex();
        const nMon = global.display.get_n_monitors();
        for (let m = 0; m < nMon; m++) {
            const wins = wu.listTilingCandidates(ws, m) || [];
            for (const w of wins) {
                const r = w.get_frame_rect();
                global.log(`tile-GEOM-DUMP mon=${m} key=${this.#windowKey(w)} "${(w.get_title && w.get_title()) || ''}" frame=(${r.x},${r.y} ${r.width}x${r.height})`);
            }
        }
    }

    // v0.747 DEBUG: where every ghost actor actually sits — the ground truth
    // for aiming a live ghost click (the planner geometry is many passes deep;
    // reading the actors beats recomputing them).
    #dumpGhostsDebug() {
        const rows = (this.#ghosts && typeof this.#ghosts.debugDump === 'function')
            ? this.#ghosts.debugDump() : [];
        if (!rows.length) { global.log('tile-DBG ghost-dump: none'); return; }
        for (const r of rows) {
            const s = r.slice || {};
            const b = r.box || {};
            global.log(`tile-DBG ghost-dump key=${r.key} slice=(${s.x},${s.y} ${s.width}x${s.height}) ` +
                `box=(${b.x},${b.y} ${b.width}x${b.height})`);
        }
    }

    #dumpStats() {
        const ps = this.#perfStats;
        global.log(`tile-PERF retiles=${ps.retiles} (focus=${ps.focusRetiles}) scheduled=${ps.retileScheduled} ` +
            `gate=${ps.gateBlesses} declineOverlap=${ps.gateOverlapDeclines} forced=${ps.gateForced} ` +
            `snap=${ps.snapBranch} grabSkip=${ps.grabSkips} push=${ps.pushRetiles} reveal=${ps.revealApplies}`);
        const wuStats = wu.getPerfStats();
        global.log(`tile-PERF snapToRect calls=${wuStats.skippedSame + wuStats.moves}: ` +
            `skipped=${wuStats.skippedSame} moved=${wuStats.moves}`);
    }

    #perfReset() {
        for (const k in this.#perfStats) this.#perfStats[k] = 0;
        wu.resetPerfStats();
    }

    #markStatusDirty() {
        if (this.#hooks) this.#hooks.requestStatusRefresh('retile');
    }

    #notify(msg) {
        try { Main.notify('omarchy-scrolling-tile', msg); } catch (e) {}
    }
}

module.exports = { Engine };
/* engine.js END */
