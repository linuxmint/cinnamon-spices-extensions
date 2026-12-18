# Changelog

## 1.0.3

* Added a "Theme Corners" settings page that can remove the theme's own title bar rounding.
* Added an option to not round tiled windows (on by default). The rounding, border and shadow are removed while a window is tiled to half or a quarter of the screen, and restored when it is untiled.
* Added a fire effect: flames burn around a window when it gets focus (only new windows, or every time), then die down to the normal shadow. The duration and flame height can be changed.
* Application names in the inclusion, exclusion and per-application border lists can now use wildcards (`*` for any text, `?` for a single character), e.g. `steam_app_*` for every game run through Proton.
* Attached modal dialogs now get their top corners rounded like other windows.
* Fixed the detection of the `get_pipeline()` API, which could lead to thin, dark anti-aliased corner edges on some Cinnamon versions.
* Fixed the corners of Wayland windows that draw part of their content in subsurfaces (e.g. Firefox).
* Fixed shadows (and the corner radius) not being redrawn at the right size after changing the display scale or the monitor layout.

## 1.0.2

* Improved Cinnamon 6.8 support.
* Added colored, gradient and rainbow animated shadows.
* Added border color option to match the theme's accent color.
* Fix the effects on scaled display (thanks to [thebrickmaster626-bit](https://github.com/klangman/CinnamonRoundedCorners/pulls?q=is%3Apr+state%3Aclosed+author%3Athebrickmaster626-bit) for the fix).
* Fix for window size tracking when expanding the window (the issue was particularly visible on left side window resizing).
* Fix an issue when unminimizing an Electron application.
* Fix missed rounding when an XWayland surface attaches late (thanks to [Geequlim](https://github.com/klangman/CinnamonRoundedCorners/pulls?q=is%3Apr+state%3Aclosed+author%3AGeequlim) for the fix).
* Fixed an issue where the windows border and shadow is drawn before the windows first frame is drawn (happens for slow starting applications).

## 1.0.1

* This fixes an issue where the VRAM is consumed at a high rate during resizing a window or when moving a window when it's partly off the screen. If the resize/movement continued for a number of seconds it could lead Cinnamon to becoming unresponsive for quite a time until a GC cycle is started.

## 1.0.0

* Initial version committed to cinnamon spices
