# Changelog

The project follows [Semantic Versioning](https://semver.org).

## [3.6.1] - 2026-12-28

### New

- **Window corners** and the **Wayland** session of Linux Mint 27 are now stable. Window corners is still off by default.
- "Open Process Manager" works on Linux Mint 27 with Superlight, its new system monitor, and opens it on the page you last used.
- A notification tells you when the saved settings cannot be read. The file is left as it was.
- The settings window asks before a preset or **Copy from** replaces values that you edited.

### Smoother

- Dragging the panel thickness no longer freezes the desktop on computers with a hard disk.
- Opening, closing and minimizing windows, workspace switches and Overview take less work.
- Rounded windows cost less, and nothing while they are hidden behind a maximized or fullscreen window.
- Changing a window corner option no longer updates every panel.
- Moving the pointer along the dock takes less work, and the icons no longer shake between two buttons.
- A floating dock follows Cinnamon's own thickness slider without jumping up and down.
- Adding, removing or resizing a panel no longer makes maximized windows jump.

### Fixed

- A new panel started with the look of a removed one.
- A dock that fits its content did not shrink when a centered applet got smaller, and grew too far for a moment on Linux Mint 27.
- On Cinnamon 6.6, a hidden dock that fits its content came back too long when a window had closed in the meantime.
- On Cinnamon 6.6, a panel changed while hidden could come back with its indicators or button backgrounds sized for the old look.
- A wide panel whose thickness was changed and set back while it was hidden came back with the button backgrounds off center.
- A panel moved in panel edit mode kept the wrong size until edit mode ended.
- A thickness slid back to its first value in Cinnamon's settings was saved one step off.
- A panel moved by Cinnamon while a mouse button was held in panel edit mode stayed out of place.
- A dock that fits its content shrank and grew for a moment when an applet was dropped in panel edit mode.
- On Wayland, a floating dock stayed visible after the pointer left through the gap at the screen edge.
- Icons were off center on a panel with a border.
- The classic Window List lost the theme's color on rounded buttons without indicators.
- With custom indicators off, the theme's line under an open application bent around a rounded button, and the focused application's line was hidden by its background.
- Rounded windows had a dark line at the edges, and lost part of their shadow on Cinnamon 6.6. Tiled windows were never rounded.
- A full disk could empty the saved settings.
- An error while the extension was turned on or off could leave a panel customized until the end of the session.
- If an update changes the limits of an option, only that option is adjusted instead of refusing all the settings.

### Security

- The installer and `diagnose.sh` no longer load Python files from the folder they are started from. Packages up to 3.6.0 have this problem.

## [3.6.0] - 2026-12-17

### New

- Support for Linux Mint 27 (Cinnamon 6.8).
- **Fit to content** is stable: a centered dock that follows the size of its applets, also with auto-hide. An empty dock stays visible and grows into a drop area in panel edit mode.
- Background gradient, panel border, and a choice of when the panel uses the opacity with window.
- Icon sizes for each panel zone, shared with Cinnamon's own setting.

### Smoother

- Moving or resizing a window no longer updates the panel on every frame.

### Fixed

- Panel thickness changed in Cinnamon's settings is kept.
- Panels keep their size and position in Overview, Expo, monitor changes and panel editing.
- Window indicators survive pinning and unpinning applications.
- Many fixes for applets, themes and settings that change while the panel is hidden or being edited.

## [3.5.3] - 2026-09-18

- Position, distance and rounded backgrounds for window indicators; colors for the application and show desktop hover.
- System, Discreet, Floating dock and Colorful presets.
- Auto-hide and intelligent hide keep the custom length, and right-clicking the panel no longer makes it blink.
- Damaged profiles no longer reset the saved settings.

## [3.5.2] - 2026-09-18

- Changing the auto-hide mode of a floating panel works without restarting Cinnamon.
- A floating panel no longer jumps when it is revealed.

## [3.5.1] - 2026-09-18

- Auto-hide and intelligent hide work with floating panels.

## [3.5.0] - 2026-09-18

- Automatic tests and release checks.

## [3.4.0] - 2026-09-18

- Package for Cinnamon Spices.

## [3.3.0] - 2026-09-18

- Window corners on Wayland, experimental.

## [3.2.0] - 2026-09-18

- The process manager shortcut only appears when the program is installed.

## [3.1.0] - 2026-09-18

- GPL-3.0-or-later license. Brazilian Portuguese and Spanish translations.

## [3.0.0] - 2026-09-18

- New identity, `adaptive-panel@mykesarria`. Settings of the development version are copied.
