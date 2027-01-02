# Alt-Tab Window Highlight

Alt-Tab Window Highlight makes the current selection in Cinnamon's classic
Alt-Tab switcher easier to find. While the switcher is open, it draws a
temporary outline inside the selected window's frame. The window that had
focus when switching began is shown with a second, quieter outline.

## Compatibility

This extension targets Cinnamon 6.8 and the classic Alt-Tab switcher on Linux
Mint. It supports the classic switcher's icons, thumbnails, and preview modes.

Coverflow, Timeline, and gesture-driven styles of switching are outside the scope of
this extension. The implementation uses Cinnamon's classic-switcher internals,
which may change in a future Cinnamon release.

## Settings

Open the extension's configuration in Cinnamon's Extensions settings. Changes
apply when the next Alt-Tab selection is shown.

| Setting | Default | Effect |
| --- | --- | --- |
| Border thickness | 25 px | Sets both outlines from 1 to 60 logical pixels. |
| Active window | Green | Marks the current Alt-Tab selection. |
| Inactive window | Purple | Marks the window that had focus when switching began. |

Hold Alt and press Tab to move forward through the switcher, or hold Alt and
press Shift+Tab to move backward. Returning to the starting window shows only
the active outline. Release Alt to activate the selection or press Escape to
cancel.

The outlines are non-interactive overlays. They do not resize windows, but
they temporarily cover the edges of window contents.

## Notes

The extension detects the four helper methods used by an earlier local patch
and suppresses only that patch's duplicate drawing helpers while it is active.
It does not modify any system file. Disabling the extension restores normal
classic-switcher behavior.

If no outline appears, make sure that Cinnamon is configured to use a classic
switcher style and check Cinnamon Looking Glass for extension errors.

## License

Alt-Tab Window Highlight is released under the GNU General Public License,
version 2 or later. See [LICENSE](files/alt-tab-highlight@marcelflymark/LICENSE).
