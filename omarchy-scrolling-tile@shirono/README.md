# omarchy-scrolling-tile


![Scrolling strip in action: the focused window fills its area, the
out-of-view window peeks in from the left edge as an activation sliver, and
the other monitor is left untouched](https://raw.githubusercontent.com/shironoY6/omarchy-scrolling-tile/main/OST_demo.png)

An extension that adds a Niri/hyprland-style horizontal scrolling layout on
X11/Cinnamon.

You can try Omarchy's hyprland or Niri scrolling mode while staying on
Linux Mint. This is a fork of `hyprmon` by og-yona, but unlike the original
it does not support dwindle mode. This extension's scrolling mode stays
close to Omarchy.

## At a glance

- Super + L toggles scrolling tile mode on (press again to turn off).
- Super + right-click drag resizes a window.
- Super + Left/Right switches windows.
- Shift + Super + Left/Right swaps window order. Ghosts are excluded.
- Super + F toggles fullscreen.
- Super + Enter opens a terminal, Omarchy-style.
- The first window fills the whole screen, the next splits 50%:50%, and
  beyond that windows keep spawning to the right. The number of windows
  shown at once on one screen is configurable in settings (default 2).
- Switching to a window that hangs off the screen snaps it to the nearer
  monitor edge, but switching to a window that is already fully visible does
  not pan the tiles.
- In a multi-monitor setup, a window protruding into the neighbouring
  monitor becomes a ghost (a fake window cropped from a screenshot) at the
  screen edge, to avoid interference with Cinnamon. A window protruding
  past the workspace edge (not the border between monitors) stays a real
  window instead.
- Besides clicking ghosts, clicking the screen edge jumps to the window in
  that direction (optional, ON/OFF in settings).

## Install

Dependency packages:

`sudo apt install gcc libx11-dev libxrandr-dev libxi-dev gettext`

With gcc + X11 headers present, the installer builds the optional
`hyprmon-edge` helper (screen-edge click transitions); with `msgfmt`, it
compiles the `po/*.po` translations (the Japanese menu included). Without
them you just get the English settings menu and no edge-click transitions.

`./install.sh` installs into `~/.local/share/cinnamon/extensions/`:

- `--symlink` — dev mode: symlink the repo instead of copying
- `--no-hotkeys` — seed `enableHotkeys` off (keyless engine)
- `--no-edge` — skip the optional screen-edge click helper
- `--no-panel` — skip the optional panel applet (see below)
- `--remove` — uninstall

Manual install: symlink this folder as
`~/.local/share/cinnamon/extensions/omarchy-scrolling-tile@shirono` and
enable it in Extension Settings.

CLI tools:

`./tile-hookctl.sh status`
`./tile-hookctl.sh send <action> key=value`

## Hotkeys & controls

Hotkeys are on by default, but can be disabled from settings (`enableHotkeys`).
Key bindings can also be changed in the extension's settings dialog.

| Action | Default |
| --- | --- |
| Focus the strip window left / right | `Super+Alt+Left/Right` |
| Transition: focus + warp pointer | `Super+Left/Right` |
| Swap strip order | `Shift+Super+Left/Right` |
| Grow / shrink focused width | `Super+Ctrl+Left/Right` / `Shift+Super+Ctrl+Left/Right` |
| Toggle scrolling strip (this monitor) | `Super+L` |
| Reveal-edge (shrink just enough to expose the off-view window) | `Super+Ctrl+R` |
| Open a terminal, tiled into the strip | `Super+Return` |
| Toggle tiling / gaps (this workspace) | `Super+T` / `Super+G` |
| Force re-tile | `Shift+Super+T` |
| Reset the focused monitor's strip (order preserved) | `Shift+Super+R` |
| Toggle float / defloat all | `Super+V` / `Shift+Super+V` |
| Toggle fullscreen for the focused window (again → back to its strip slot) | `Super+F` |
| Show engine status (notification) | `Shift+Super+S` |

**Cinnamon already binds Super+Left/Right** to its own window tiling
(`push-tile-left/right`). To resolve the conflict, either clear that
binding in Cinnamon's shortcut settings or rebind it to a different key.


## Companion extension — mac-keys

The conflict with Cinnamon can also be resolved by installing the companion
project [mac-keys](https://github.com/shironoY6/mac-keys). mac-keys is an
extension that lets you copy/paste/select-all with the cmd key even on Linux.

The strip hotkeys above are built into this extension (`enableHotkeys`, on by
default), so mac-keys is optional. It registers the same strip combos as the
built-ins, with focus and swap on the classic map (Shift+Super = focus,
Alt+Super = swap). Cinnamon gives one owner per combo and drops the loser
silently, so keep exactly one of the two enabled: mac-keys' installer offers
to turn `enableHotkeys` off for you — or rebind `focusLeft/RightHotkey` and
`swapLeft/RightHotkey` in this extension's Configure dialog and skip
mac-keys entirely. mac-keys is not on cinnamon-spices; install it from its
GitHub repo.

## How window transitions behave — differences from Omarchy

- It was impossible to fully recreate Omarchy's scrolling tiles, so it has
  become a mod tuned to my personal taste.
- **Focus rule:** nothing moves for a fully visible focused window. In
  Omarchy the transition already starts by hovering but this extension needs
  a click. A window hanging off the screen snaps to the monitor edge on click,
  and the other windows pack around it.
- **Reveal-edge (`Super+Ctrl+R`):** shrinks the visible windows by the
  smallest amount that exposes the edge band of the off-view window. Never
  grows. Also useful to repair the layout when it goes wrong.
- **Resize pushes neighbours in the direction of the change:** resize a
  window with a right-click drag while holding Super, and the other windows
  are pushed out.
- **Reorder:** swap windows with a left-click drag while holding Super.

**Off-view windows.** How much a window overflows changes how it is handled.

- **Protruding past the workspace edge** (i.e. no other monitor beyond): as
  long as the majority of the window stays on the monitor, it stays a real
  clickable window, not a ghost.
- **Protruding into a neighbouring monitor:** to stop Muffin from splitting
  it onto the neighbouring monitor, it is replaced by a ghost (a fake window
  made from a screenshot) and the actual window body is minimized. This is
  a necessary measure for achieving per-monitor scrolling mode.
- **Fully off-screen:** fully minimized with no ghost. Its order in the
  strip is preserved, so the surrounding tiles are reconstructed on
  re-focus.

## External tools & IPC

`~/.config/omarchy-scrolling-tile@shirono/hooks/` — `command.json` (consumed
every 100 ms), `status.json`, `tile-order.json` (the engine's strip-order
mirror, rewritten only when the order changes — the companion applet reads
it), and the edge-state gate the edge strips consult.
Actions: `focus-neighbor`, `focus-neighbor-pointer`, `focus-edge`,
`swap-neighbor`, `resize-step`, `toggle-scrolling`, `reveal-edge`,
`open-terminal`, `toggle-tiling`, `toggle-gaps`, `retile`, `reset-layout`,
`activate-window`, `toggle-float`, `defloat-all`,
`show-status`, `notify`, `dump-geometry`, `dump-stats`, `dump-ghosts`,
`perf-reset`, `perf-ab`.

The optional `hyprmon-edge` C helper (built and autostarted by `install.sh`)
puts invisible 2px click areas on the exact left/right edge of every monitor:
a click steps the strip toward that edge, and an edge click on another monitor
activates the window nearest it. With ghosts always present in the default
setup, it is not really needed.

## strip-window-list applet

![strip-window-list on the panel: window icons in strip order](https://raw.githubusercontent.com/shironoY6/omarchy-scrolling-tile/main/OST_applet.png)

The strip-window-list applet shows the tiles around the focused window in
strip order, and is handy for switching to windows farther away than a
ghost click can reach.

The `panel/` subdirectory ships it; `install.sh` copies it into
`~/.local/share/cinnamon/applets/`, but it is not added to a panel
automatically — add an instance on each monitor you need it (panel center
looks best). Every instance renders ITS monitor's strip.

- It reads `hooks/tile-order.json` (see above) and only repaints when the
  engine actually rewrote the order.
- **Scope:** only ±3 windows around the focused one (max 7 icons), so the
  widget stays a fixed length however many tiles there are. When there is
  no focus, it shows the head of the strip. The applet hides itself when
  the monitor has no tiles.
- **Focused** icons are highlighted; off-screen minimized windows stay
  dimmed at their strip position.
- **Left click** activates: the engine restores the window if minimized and
  pans it into view (`activate-window`).
- **Middle click** minimizes the window (it leaves the strip and stays out
  of sight until restored); middle-clicking a minimized window restores it.

## Settings

Configure dialog (Cinnamon → Preferences → Extensions → Configure):

![omarchy-scrolling-tile settings](https://raw.githubusercontent.com/shironoY6/omarchy-scrolling-tile/main/OST_extension_settings.png)

By default, two windows are shown at once. Steam is set as an exception to
the tiling engine. The spacer pixels around each window, the pixels between
windows, and the ghost width are all configurable.

See the tooltips for details on each setting.

## Development

This extension is a fork of `hyprmon` by og-yona. The dependent model
modules are collected in the `hyprmon/` folder — `tiling-state-io.js` and
`forced-float-rules.js` used as-is from
[hyprmon](https://github.com/og-yona/hyprmon), and `scrolling-layout.js`,
`window-utils.js` and `window-grabs.js` modded here (minimized-window
gates, Super-key mouse-drag detection).
`node scroll-overflow.test.js` runs the model unit tests.

## Translations

The Configure dialog is translated with gettext under the uuid domain: `po/`
holds the template (regenerate with `cinnamon-xlet-makepot .`) and the
translations, and Japanese ships as `po/ja.po`. `install.sh` compiles them to
`~/.local/share/locale/`. The dialog follows the session locale.

## License & attribution

GPL-3.0 — see [LICENSE](LICENSE). Based on [hyprmon](https://github.com/og-yona/hyprmon)
by og-yona; the scrolling engine, hotkey front-end and the `hyprmon-edge`
helper (our own, named for the hyprmon-style hooks protocol it reads) are by
shirono, 2026.