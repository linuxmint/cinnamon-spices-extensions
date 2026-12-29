# Focus Window Border

Focus Window Border makes it easier to see which window will receive your
keystrokes. By default, the focused window has a green outer border and
other windows have gray outer borders. The borders follow the windows as
you move, resize or switch between them.

Click a visible border with the left mouse button to focus the window and
bring it to the front. Drag a side to change the width, the top or bottom
to change the height, or a corner to change both. The pointer shows the
resize direction. Windows with a fixed size can still be focused.

## Settings

Open **System Settings → Extensions**, enable **Focus Window Border** and
click its settings button. Changes take effect immediately.

| Window | Default color | Default width |
| --- | --- | --- |
| Focused | Green | 15 px |
| Unfocused | Gray | 15 px |

Choose a color and a width from 0 to 50 logical pixels for each group.
Set the width for unfocused windows to **0** to highlight only the focused
window.

## Compatibility

This extension targets Cinnamon 6.8 and was tested on Cinnamon 6.8.7.
It draws borders around application windows, dialogs and utility windows.
It skips the desktop, panels, menus and fullscreen windows.

Only the visible border outside the window accepts clicks and drags.
Setting a width to zero also removes that group's extra mouse target.
The window manager or screen edges can clip outer borders, especially
when a window is maximized.

## License

Focus Window Border is released under the GNU General Public License,
version 2 or later. See [LICENSE](files/focus-border@marcelflymark/LICENSE).
