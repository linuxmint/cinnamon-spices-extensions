# Enhanced Cinnamon Panel

A customizable raised window list that places running applications above the native bottom panel. Five styles (Classic, Raised, Floating, Minimal and Manila Folder) and 37 preferences control appearance, spacing and alignment. Manila Folder tabs stack by recent use without rearranging button positions.

## Compatibility

Targets Cinnamon 6.6. The original v0.2.5 was tested on Linux Mint 22.3, Cinnamon 6.6.9, X11, one monitor and one always-visible bottom panel. A native Window List or Grouped Window List must be configured. Wayland, multiple monitors and auto-hide panels are not supported. Private Cinnamon interfaces are used. Version 0.2.6 fully suspends its runtime during native Panel Edit Mode and resumes afterward. Live drag-and-drop verification is pending.

## Usage

Enable the extension in Cinnamon System Settings > Extensions. Open its configuration there or through Enhanced Panel Settings in the bottom panel context menu. The default style is Manila Folder, with Hide when empty visibility. The native window list is temporarily hidden while the enhanced row is visible. Disable the extension before editing native pinned applications. If native components do not return after disabling, save work and log out and back in.

Existing installations using the same UUID should not be installed alongside this variant. Back up preferences before changing distribution channels; older schemas may lose values under Cinnamon native migration. This variant does not directly edit settings files.

## Development and license

Human-directed, extensively AI-assisted development. No telemetry or runtime AI dependency. GPL-2.0-or-later for material the project has rights to license. See the accompanying provenance record for attribution and licensing qualifications. This is a review candidate, not an approved Spice.
