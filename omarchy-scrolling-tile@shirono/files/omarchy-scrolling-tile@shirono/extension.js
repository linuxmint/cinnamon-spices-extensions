/* extension.js */
// omarchy-scrolling-tile — the scrolling-strip tiling engine extracted from
// hyprmon. Tiling only: no BSP, no sideviews, no opacity, no borders. It reads
// its own settings and owns the file IPC at
// ~/.config/omarchy-scrolling-tile@shirono/hooks/ (command.json consumed on
// poll, status.json rewritten on dirty). The optional hotkey front-end is
// merged in (hotkeys.js, optional via the enableHotkeys setting): presses are
// dispatched straight into the engine's command dispatcher, while the file IPC
// stays available for external tools such as tile-hookctl.sh.

const { Engine } = require('./engine');

const UUID = 'omarchy-scrolling-tile@shirono';
let engine = null;

//
// Cinnamon extensions lifecycle functions
//

function init() {
}

function enable() {
    engine = new Engine(UUID);
}

function disable() {
    if (engine) {
        engine.destroy();
        engine = null;
    }
}
/* extension.js END */