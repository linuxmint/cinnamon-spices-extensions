# Plotter

Snap windows into zones. Hold **Shift** while dragging a window and the zones of your
layout appear; drop the window and it fills the highlighted zone.

![Plotter in action](screenshot.png)

## Using it
- **Shift + drag** a window: zones appear on the monitor under the mouse. Release to snap.
  Let go of Shift before releasing to drop the window normally.
- **Drag to the line between zones** to stretch the window across all of them.
- **Shift + Ctrl + drag** spans from the zone where you pressed Ctrl to the zone under the mouse.
- Dragging a window Plotter snapped gives it back its original size.
- **Super + Shift + Z** switches to the next layout on the monitor under the mouse.
- **Super + Shift + E** opens the visual layout editor.

## Layout editor
Click to split a zone side by side, Shift + click to split it top/bottom, drag a line to
resize. Ctrl + click selects zones; M merges them, Delete removes them. Ctrl + Z undoes,
Esc closes without saving. Built-in templates are never changed: saving one makes a copy.

Your layouts are stored in `~/.config/plotter/layouts.json` and can also be edited by hand.
Zone positions are fractions of the screen, so layouts work at any resolution.

## Multiple monitors
The primary monitor uses the layout picked in the settings. Give another monitor its own
layout by switching layouts or opening the editor with the mouse on that monitor.

## Settings
Layout, hotkeys, zone and highlight colours, horizontal and vertical gaps, zone numbers, how close to a zone
line spanning starts, and whether to restore window sizes.

## Note
While Shift is held during a drag, Plotter moves the window itself instead of the window
manager. Muffin snaps windows to screen and window edges when Shift is held during a move,
which would fight with the zones.

Source and issues: https://github.com/fscopel/plotter
