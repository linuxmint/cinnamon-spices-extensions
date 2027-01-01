/* hotkeys.js */
// Optional hotkey front-end for the strip (macOS-style).
//
// Registers the strip hotkeys and dispatches each press
// STRAIGHT into the engine's command dispatcher — the same action table the
// file-IPC hooks use (focus-neighbor, resize-step, toggle-gaps, ...), so a
// keypress takes one code path whether it came from a hotkey, tile-hookctl.sh,
// or any external script. No intermediate command.json round-trip for hotkeys;
// the file IPC stays available for external tools.
//
// Gated by the enableHotkeys setting (default on). Off = keyless engine, the
// pre-merge behavior. Plain Super+Left/Right carry the "transition into"
// action (focus-neighbor-pointer: activate + pointer warp); if Cinnamon's own
// window-snapping keys are ever re-enabled on the same combos, rebind them
// here via the transitionLeft/RightHotkey settings.

const Main = imports.ui.main;

class Hotkeys {
    #getSettingsData;
    #dispatch;

    // key id -> settings key -> engine action (+ extra payload fields)
    static BINDINGS = [
        ['tile-focus-left', 'focusLeftHotkey', 'focus-neighbor', { dir: 'left' }],
        ['tile-focus-right', 'focusRightHotkey', 'focus-neighbor', { dir: 'right' }],

        // Transition INTO the neighbour: activate + pointer warp (see
        // #focusNeighborPointer). Plain Super+arrow by default.
        ['tile-transition-left', 'transitionLeftHotkey', 'focus-neighbor-pointer', { dir: 'left' }],
        ['tile-transition-right', 'transitionRightHotkey', 'focus-neighbor-pointer', { dir: 'right' }],

        ['tile-swap-left', 'swapLeftHotkey', 'swap-neighbor', { dir: 'left' }],
        ['tile-swap-right', 'swapRightHotkey', 'swap-neighbor', { dir: 'right' }],

        ['tile-grow-left', 'growLeftHotkey', 'resize-step', { sign: 1 }],
        ['tile-grow-right', 'growRightHotkey', 'resize-step', { sign: 1 }],
        ['tile-shrink-left', 'shrinkLeftHotkey', 'resize-step', { sign: -1 }],
        ['tile-shrink-right', 'shrinkRightHotkey', 'resize-step', { sign: -1 }],

        ['tile-toggle-scrolling', 'scrollingToggleHotkey', 'toggle-scrolling', null],
        ['tile-reveal-edge', 'revealEdgeHotkey', 'reveal-edge', null],
        ['tile-open-terminal', 'openTerminalHotkey', 'open-terminal', null],

        ['tile-toggle-tiling', 'tilingToggleHotkey', 'toggle-tiling', null],
        ['tile-toggle-gaps', 'gapsToggleHotkey', 'toggle-gaps', null],
        ['tile-retile', 'retileHotkey', 'retile', null],
        ['tile-reset-layout', 'resetHotkey', 'reset-layout', null],

        ['tile-toggle-float', 'floatToggleHotkey', 'toggle-float', null],
        ['tile-defloat-all', 'defloatAllHotkey', 'defloat-all', null],

        ['tile-toggle-fullscreen', 'fullscreenToggleHotkey', 'toggle-fullscreen', null],

        ['tile-show-status', 'showStatusHotkey', 'show-status', null],
    ];

    constructor(getSettingsData, dispatch) {
        this.#getSettingsData = getSettingsData;
        this.#dispatch = dispatch;
    }

    disable() {
        for (const [id] of Hotkeys.BINDINGS) {
            try { Main.keybindingManager.removeHotKey(id); } catch (e) {}
        }
    }

    enable() {
        this.disable();

        const sd = this.#getSettingsData ? (this.#getSettingsData() || Object.create(null)) : Object.create(null);

        for (const [id, settingKey, action, extra] of Hotkeys.BINDINGS) {
            const binding = String(sd?.[settingKey]?.value || '').trim();
            if (!binding) continue;

            const handler = () => {
                try { this.#dispatch(action, extra || null); } catch (e) {}
            };

            try { Main.keybindingManager.addHotKey(id, binding, handler); } catch (e) {}
        }
    }
}

module.exports = { Hotkeys };
/* hotkeys.js END */