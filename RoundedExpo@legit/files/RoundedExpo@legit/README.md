# Rounded Expo

![Workspace corners without and with Rounded Expo](../../screenshot.png)

A Cinnamon extension that rounds the workspaces in Expo (the workspace switcher) to match the theme.

Some themes, such as [GoldenGlass](https://github.com/legitimate-g/GoldenGlass), round the frame around each workspace. Cinnamon draws the workspace itself as a plain rectangle, so its square corners stick out past that frame. A theme can't fix this, because Cinnamon can only clip to rectangles.

## Features
* Uses the frame's `border-radius` from the active theme, so there is nothing to configure.
* Leaves themes with square frames unchanged.
* Follows the zoom animation when Expo opens and closes.

## Compatibility
Made for Cinnamon 6.6. Tested on Cinnamon 6.6.9 (X11) with one monitor.

## Installation
Open **System Settings > Extensions > Download**, install **Rounded Expo**, then enable it under **Manage**.
