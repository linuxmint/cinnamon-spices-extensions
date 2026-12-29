# Changelog

## 1.0.2

### Added
- **Hide unpinned applications** (`hide-unpinned`): Option to display only pinned apps on the dock.
- **Hide delay** (`hide-delay`): Configurable delay before auto-hiding the dock.
- **Icon spacing** (`icon-spacing`): Adjustable spacing between dock icons, factored into dynamic overflow scaling.
- **Screen-edge margin** (`dock-margin`): Adjustable distance between the dock and the screen edge (when not in full-width mode), with an extended hover area to prevent dead zones.
- **Last-focused window memory**: Remembers and restores the most recently focused window of an application when minimizing/restoring from the dock.

### Improved
- **Application matching & pinning**: Added `StartupWMClass` matching, `Exec` binary fallback (ignoring generic wrappers/launchers), canonical `.desktop` ID pinning (fixing `window:*` IDs), and support for pinning/launching non-indexed `.desktop` entries (fixes apps such as DaVinci Resolve).
- **Multi-monitor selection**: Reworked `MonitorSelector.py` to query Muffin's logical monitor order via D-Bus (`org.cinnamon.Muffin.DisplayConfig`) with a GDK fallback, ensuring index parity across X11 and Wayland.
- **Vertical & horizontal spacing**: Unified internal button padding so icon spacing remains consistent across all dock orientations.

### Fixed
- **Off-screen menus & tooltips**: Clamped context menus and tooltips to the active monitor's work area, preventing menus from clipping off-screen when dock alignment is set to Start or End.
- **Custom-skinned windows**: Improved focus detection for `SKIP_TASKBAR` windows sharing the same PID and `WM_CLASS` (e.g., VLC with custom skins).
- **Stability**: Hardened `_updatePosition()` against lockups during wake/DPMS or monitor changes, and prevented Overview/Expo timer race conditions.


## 1.0.1

* Fix an issue where the progress bar could display a full bar at 1%
* Fix an issue where the notification badge could appear on the wrong app without taking official hints into account (rawHint or rawAppName)
* Fix dock not unhiding when using "Show Desktop"
* Add an option to hide unpinned apps
* Various minor fixes

## 1.0.0

* Initial release
