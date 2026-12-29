# Modern Overview

Replaces Cinnamon's Overview with one place to see your windows, open applications and search.

## What it does

- **Windows**: the open windows of the current workspace, with their icon and title. Drag a window to another monitor or, at the screen edge, to another workspace. Click the empty area and drag to change workspace.
- **Applications**: every installed application in a scrollable grid. Drag one onto a workspace to open it there.
- **Search**: start typing in any view. Results come from applications, places (home folders, bookmarks, drives), files in your home folder and a calculator. A last result can search the web.
- Right-click an application, file or window for more actions.
- Colors follow your window theme, light or dark.

## How to open it

Use whatever already opens the Overview in Cinnamon: the keyboard shortcut (System Settings → Keyboard → Shortcuts), a hot corner (System Settings → Hot Corners) or a touchpad gesture (System Settings → Gestures, off by default in Cinnamon; swipe down with three fingers). Activate it twice in a row to go straight to Applications. A panel button for Applications can be turned on in the settings.

## Keyboard

| Key | Action |
| --- | --- |
| Letters | Search |
| Arrows, Home, End, Page Up/Down | Move the selection |
| Enter | Open the selection |
| Tab | Switch between Windows and Applications; in Search, go to the next result |
| Menu or Shift+F10 | Actions for the selection |
| Esc | Go back one step, then close |

## Privacy

- File search looks only at file and folder names in your home folder. It can be turned off.
- Applications you use often rank higher. That history stays in `~/.cache/modern-overview@mykesarria/` and is deleted when you turn the option off.
- Nothing is sent to the web until you choose the web result. It can be turned off, and the search engine can be changed.
- Window previews can be blurred.

## Older computers

If animations are not smooth, turn on **Lightweight mode** in the settings.

## Compatibility

Cinnamon 6.6 and 6.8, on X11 and Wayland.

## License

GPL-2.0-or-later. Parts are adapted from Cinnamon's own Overview.
