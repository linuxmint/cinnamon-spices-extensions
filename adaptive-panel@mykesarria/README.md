# Adaptive Panel 3.6.1

Give each Cinnamon panel its own look and size: transparency that reacts to windows, floating docks, rounded corners, borders, gradients, window indicators and more. Everything you do not turn on stays exactly as Cinnamon and your theme define it.

![Six desktops with different panels, light and dark: floating docks with a bar on top, a floating taskbar, a side dock, a side panel and a gradient bar](screenshot.png)

## What it does

- **Opacity:** choose how transparent the panel is, and make it more solid when a window touches it, when a window is maximized, or when the focused window touches it.
- **Size and position:** thickness, length, alignment, and a floating panel with a gap to the screen edge. **Fit to content** makes a centered dock that grows and shrinks with its applets.
- **Style:** background color or gradient, border, rounded corners and shadow.
- **Window list:** seven indicator styles for focused and open windows, hover effects and rounded button backgrounds, for the Window List and the Grouped Window List.
- **Maximized windows:** the panel can go back to the screen edge or to its full length while a window is maximized.
- **Auto-hide:** works with Cinnamon's auto-hide and intelligent hide, also with a floating dock.
- **Window corners:** optionally round the corners of application windows.

Each panel has its own profile, on any side of any monitor. The window corners option and the panel menu shortcut apply to the whole desktop.

## Install

Open **System Settings → Extensions → Download**, look for **Adaptive Panel**, install it, then turn it on in the **Manage** tab.

On the first start only the main panel is customized, with 75% opacity. Turn on other panels one by one in the settings.

## Use

1. Right-click an empty area of the panel and choose **Customize panel**. The gear button in **System Settings → Extensions** opens the same window.
2. Pick the panel under **Selected panel** and turn on **Customization**.
3. Change what you want. Changes apply at once.

**For a dock in two clicks:** on the **Style** tab, choose **Visual preset → Floating dock** and click **Apply preset**.

Good to know:

- Turning **Customization** off returns the panel to Cinnamon's look and keeps your values for later.
- **Copy from** copies the settings of another panel.
- **Reset this panel** goes back to the default values.
- The menu at the top right of the settings window exports and imports your settings.

## Compatibility

| System | X11 | Wayland |
| --- | --- | --- |
| Cinnamon 6.8 (Linux Mint 27) | Supported | Supported |
| Cinnamon 6.6 (Linux Mint 22.3, LMDE 7) | Supported | Experimental, as in Cinnamon itself |

**Window corners** is off by default. A rounded window that changes all the time, such as a video, can double the work of the graphics card. Windows that stay still, or that are hidden behind a maximized one, cost almost nothing. Some Wayland applications draw their own rounded corners; the extension can only make those larger.

## Troubleshooting

- **The panel did not change:** check that **Customization** is on for that panel, and that the right panel is selected.
- **Windows go behind the panel, or leave a gap:** see **Behavior → Window overlap**.
- **A notification says that the settings could not be read:** the file is damaged. The panels keep Cinnamon's look and the file is left as it was. Turn the extension off, rename `~/.config/cinnamon/spices/adaptive-panel@mykesarria/adaptive-panel@mykesarria.json` and turn it on again: it starts with the default values. If you had exported your settings, import them afterwards.
- **Something looks wrong after an update:** turn the extension off and on. If it stays, log out and back in. On Wayland, restarting Cinnamon ends the session.
- **"Open Process Manager" is missing from the panel menu:** it needs Superlight or GNOME System Monitor.

## Report a problem

Open an issue where you got the extension, mention `adaptive-panel@mykesarria`, and include:

- your distribution, the Cinnamon version (`cinnamon --version`) and whether the session is X11 or Wayland;
- what you did, what you expected and what happened, with a screenshot if possible;
- messages of the extension in **Looking Glass** (`Alt+F2`, type `lg`, **Log** tab);
- the output of this command, run while the problem is visible:

```bash
gdbus call --session --dest org.Cinnamon --object-path /org/Cinnamon/AdaptivePanel --method org.Cinnamon.AdaptivePanel.GetDiagnostics
```

That output lists your panels, the extension's settings and, when window corners are on, the names of the open applications. Read it before posting.

Bugs, tips and ideas are also welcome by e-mail, in English or Portuguese: <mykesarria@gmail.com>.

## Languages and license

English, Brazilian Portuguese and Spanish, chosen by the system language. License: GPL-3.0-or-later. The JavaScript files are generated from TypeScript; the source code is at <https://github.com/mykesarria/adaptive-panel>.
