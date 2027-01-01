/* window-grabs.js */

const Clutter = imports.gi.Clutter;
const Meta = imports.gi.Meta;

// v0.723: Super-key detection at grab end. Muffin treats Super+drag exactly
// like a plain drag (its pointer path never looks at modifiers), so the ONLY
// place the difference survives is the modifier state of the release event.
// `grab-op-end` is emitted synchronously inside the current-event push/pop
// window (muffin display.c), so Clutter.get_current_event() is the release
// event here. MOD4_MASK (bit 64) = Super/Windows. Empirically verified live:
// plain drags read 16 (NumLock lock bit), Super drags 80.
const CLUTTER_MOD4_MASK_FALLBACK = 64;

function superModifierMask() {
    try {
        if (Clutter.ModifierType && Number.isFinite(Clutter.ModifierType.MOD4_MASK))
            return Clutter.ModifierType.MOD4_MASK;
    } catch (e) {}
    return CLUTTER_MOD4_MASK_FALLBACK;
}

function currentEventSuperHeld() {
    try {
        const ev = Clutter.get_current_event();
        if (ev && typeof ev.get_state === 'function')
            return (ev.get_state() & superModifierMask()) !== 0;
    } catch (e) {}
    return false;
}

// Diagnostics: the RAW modifier state of the event current in the grab-op-end
// handler (-1 when there is no event). Lets the debug log tell a genuine
// Super drag from a misread one.
function currentEventModifierState() {
    try {
        const ev = Clutter.get_current_event();
        if (ev && typeof ev.get_state === 'function')
            return ev.get_state();
    } catch (e) {}
    return -1;
}

function isResizeGrabOp(op) {
    try {
        if (Meta.GrabOp.RESIZING !== undefined && op === Meta.GrabOp.RESIZING) return true;
        if (Meta.GrabOp.KEYBOARD_RESIZING !== undefined && op === Meta.GrabOp.KEYBOARD_RESIZING) return true;

        const keys = [
            'RESIZING_N','RESIZING_S','RESIZING_E','RESIZING_W',
            'RESIZING_NE','RESIZING_NW','RESIZING_SE','RESIZING_SW',
        ];
        for (const k of keys) {
            if (Meta.GrabOp[k] !== undefined && op === Meta.GrabOp[k]) return true;
        }
    } catch (e) {}
    return false;
}

function isMoveGrabOp(op) {
    if (op === Meta.GrabOp.MOVING) return true;
    try {
        if (Meta.GrabOp.KEYBOARD_MOVING !== undefined && op === Meta.GrabOp.KEYBOARD_MOVING) return true;
        if (Meta.GrabOp.MOVING_UNCONSTRAINED !== undefined && op === Meta.GrabOp.MOVING_UNCONSTRAINED) return true;
    } catch (e) {}
    return false;
}

function connectWindowGrabs(signalManager, handlers) {
    const h = handlers || Object.create(null);

    signalManager.connect(global.display, 'grab-op-begin', (display, screen, window, op) => {
        if (!window || window.window_type !== Meta.WindowType.NORMAL) return Clutter.EVENT_PROPAGATE;

        if (isResizeGrabOp(op)) {
            try { if (typeof h.onResizeBegin === 'function') h.onResizeBegin(window, op); } catch (e) {}
            return Clutter.EVENT_PROPAGATE;
        }

        if (isMoveGrabOp(op)) {
            try { if (typeof h.onMoveBegin === 'function') h.onMoveBegin(window, op); } catch (e) {}
            return Clutter.EVENT_PROPAGATE;
        }

        return Clutter.EVENT_PROPAGATE;
    });

    signalManager.connect(global.display, 'grab-op-end', (display, screen, window, op) => {
        if (!window || window.window_type !== Meta.WindowType.NORMAL) return Clutter.EVENT_PROPAGATE;

        if (isResizeGrabOp(op)) {
            try { if (typeof h.onResizeEnd === 'function') h.onResizeEnd(window, op); } catch (e) {}
            return Clutter.EVENT_PROPAGATE;
        }

        if (isMoveGrabOp(op)) {
            try { if (typeof h.onMoveEnd === 'function') h.onMoveEnd(window, op, currentEventSuperHeld(), currentEventModifierState()); } catch (e) {}
            return Clutter.EVENT_PROPAGATE;
        }

        return Clutter.EVENT_PROPAGATE;
    });
}

module.exports = { connectWindowGrabs, isResizeGrabOp, isMoveGrabOp, currentEventSuperHeld, currentEventModifierState };
/* window-grabs.js END */
