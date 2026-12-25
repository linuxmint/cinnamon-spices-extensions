# Maximize to Workspace (Cinnamon Extension)

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)
[![Cinnamon](https://img.shields.io/badge/Cinnamon-5.4%20--%206.8-87cf3e.svg)](https://github.com/linuxmint/cinnamon)

> **[Leia em Português (pt-BR)](README_pt.md)**

A **Cinnamon / Muffin** extension (`maximize-to-workspace@phenrique-coder`) inspired by GNOME's *Maximize Window Into New Workspace* and *ScreenToSpace* that automatically moves fully maximized (and optionally fullscreen) windows into a dedicated workspace, returns them on unmaximize, and cleans up empty temporary workspaces.

## Screenshots

![Maximize to Workspace — Light & Dark Modes](screenshot.png)

| Screen | Light Mode | Dark Mode |
| :---: | :---: | :---: |
| **General** | ![General Light](screenshots/general-light.png) | ![General Dark](screenshots/general-dark.png) |
| **Overview and Gestures** | ![Overview and Gestures Light](screenshots/overview-gestures-light.png) | ![Overview and Gestures Dark](screenshots/overview-gestures-dark.png) |
| **Ignored Apps** | ![Ignored Apps Light](screenshots/ignored-apps-light.png) | ![Ignored Apps Dark](screenshots/ignored-apps-dark.png) |

## Features

- **Smart dedicated workspace allocation:** Only moves a window when there is at least one other eligible window on the current workspace (if it is already alone, it stays put).
- **Configurable workspace strategy:** Reuse an existing empty workspace (default) or always create a new workspace at the end.
- **Native Muffin dynamic workspaces integration:** Includes a toggle synchronized bidirectionally with `org.cinnamon.muffin dynamic-workspaces`. Automatically adapts to Muffin's dynamic workspace lifecycle without conflicts, or creates/removes workspaces on demand when disabled.
- **Automatic restore & cleanup:** Returns unmaximized windows to their original workspace (if it still exists), restores focus on window close, and automatically removes empty workspaces (always keeping at least 1 workspace).
- **Fullscreen support (optional):** Disabled by default; smoothly handles maximized ↔ fullscreen transitions inside a dedicated workspace.
- **Tiling-safe:** Triggers only on full maximization (both horizontal and vertical), ignoring half-screen or quarter-screen tiling.
- **Multi-monitor aware:** Primary monitor only by default; when enabled for all monitors, checks per-monitor occupancy and respects Muffin's `workspaces-only-on-primary`.
- **Minimized windows handling:** Configurable option to ignore (default) or count minimized windows when checking if a workspace is occupied.
- **Two-stage 3-finger touchpad swipe (optional):** Swipe up once for Window Overview (`Scale`), swipe up a second time for All Workspaces (`Expo`); swipe down steps back one stage at a time (`Expo` → `Overview` → `Desktop`) with live finger-tracking.
- **Mouse and keyboard navigation:** Switch workspaces anywhere on screen with `Super + mouse scroll` (without scrolling the window underneath), double-tap `Super` (< 1s, configurable) to open Window Overview, scroll inside Window Overview to move between workspaces without closing it, customize scroll direction and wrap-around, and optionally bind a keyboard shortcut to cycle `Desktop → Overview → All Workspaces`.
- **Live workspace previews bar in Window Overview (optional):** Displays clickable live workspace thumbnails at the top of Window Overview, with drag-and-drop window moving onto thumbnails or `+`, right-click to preview without closing Overview, middle-click or `×` to close a workspace, background `+` creation (configurable focus switch), **All Workspaces** (`Expo`), and a quick **Settings** gear button.
- **Alt+Tab across all workspaces:** Toggle synchronized bidirectionally with `org.cinnamon alttab-switcher-show-all-workspaces`.
- **Panel workspace switcher & system tray icon (optional):** Display a compact workspace indicator (`1`, `2`, `3`...) in the Cinnamon panel (click to switch, middle-click to remove, scroll to navigate) and/or place the extension icon in the panel tray with a quick menu for workspaces, Window Overview, All Workspaces, and Settings.
- **Application blacklist (`WM_CLASS`):** Native editable list in Cinnamon Settings (case-insensitive match).

## Compatibility

- Linux Mint / Cinnamon **5.4 – 6.8** (**X11** and **Wayland** sessions)

## Supported Languages

English (default), Brazilian Portuguese (`pt_BR`), European Portuguese (`pt_PT`), Spanish (`es`), French (`fr`), German (`de`), Italian (`it`), Russian (`ru`), Simplified Chinese (`zh_CN`), Japanese (`ja`), Dutch (`nl`), Polish (`pl`), and Ukrainian (`uk`).

## Installation

```bash
git clone https://github.com/phenrique-coder/Maximize-To-Workspace-Cinnamon.git
cd Maximize-To-Workspace-Cinnamon
./install.sh
```

Then open **System Settings → Extensions**, find **Maximize to Workspace**, and enable it.

To uninstall:

```bash
./install.sh --uninstall
```

## Debugging

- **Live logs:** `tail -f ~/.xsession-errors` or `journalctl -f /usr/bin/cinnamon`
- **Looking Glass:** `Alt+F2` → `lg` → **Log** tab
- **Reload extension (works on both Wayland and X11, including `lib/*.js` on Cinnamon 6.x):**
  ```bash
  dbus-send --session --dest=org.Cinnamon --type=method_call /org/Cinnamon org.Cinnamon.ReloadXlet string:'maximize-to-workspace@phenrique-coder' string:'EXTENSION'
  ```
- **Restart Cinnamon shell (X11 only, for older Cinnamon 5.x `lib/*.js` cache):** Press `Alt+F2` → `r` → `Enter`.
- **Open settings window from terminal (for Python/GTK tracebacks):**
  ```bash
  python3 /usr/share/cinnamon/cinnamon-settings/xlet-settings.py extension maximize-to-workspace@phenrique-coder
  ```

## Packaging

```bash
./package.sh
```

Validates JSON schemas, JavaScript syntax (`cjs`), and gettext catalogs (`msgfmt --check`), then outputs `dist/maximize-to-workspace@phenrique-coder-vX.Y.Z.zip`.

## License

GPL-3.0 — see [LICENSE](LICENSE).
