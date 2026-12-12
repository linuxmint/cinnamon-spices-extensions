# Enhanced Cinnamon Panel

Enhanced Cinnamon Panel provides a customizable raised
taskbar above the native bottom panel, separating running
applications from pinned launchers and other panel applets.

## Features

- Five appearance styles: Classic, Raised, Floating,
  Minimal and Manila Folder.
- 37 configurable preferences.
- Customizable colors, sizing, spacing and alignment.
- Automatic or always-visible taskbar.
- Manila Folder tabs stack by recent use without
  rearranging button positions.
- Reversible native window-list integration.
- Automatic runtime suspension during Panel Edit Mode.

## Compatibility

Tested on Linux Mint 22.3 with Cinnamon 6.6.9 under X11,
using one monitor and one always-visible bottom panel.

A native Window List or Grouped Window List applet must
be configured.

Wayland, multiple monitors and auto-hide panels are not
currently supported.

The extension uses some private Cinnamon interfaces.

## Usage

Enable Enhanced Cinnamon Panel through Cinnamon System
Settings > Extensions.

Open its configuration through Extensions or the
Enhanced Panel Settings entry in the bottom panel
context menu.

The default appearance is Manila Folder, with Hide when
empty visibility.

The native window list is temporarily hidden while the
enhanced taskbar is visible.

During native Panel Edit Mode, the extension temporarily
suspends its runtime and restores native panel behavior.
Normal operation resumes after Panel Edit Mode ends.

If native components do not return after disabling the
extension, save your work and log out and back in.

## Existing installations

Do not install multiple distributions of this extension
using the same UUID.

Back up existing preferences before changing distribution
channels. Older settings schemas may lose values during
Cinnamon's native migration process.

This extension uses Cinnamon's native settings interface
and does not directly modify Cinnamon's JSON settings files.

## Development and licensing

Enhanced Cinnamon Panel was independently developed
through human-directed, extensively AI-assisted
development sessions using ChatGPT.

No telemetry, advertising or runtime AI dependency.

- Maintainer: nowhereman8682
- License: GPL-2.0-or-later

See the accompanying LICENSE and PROVENANCE.md files for
licensing and attribution information.
