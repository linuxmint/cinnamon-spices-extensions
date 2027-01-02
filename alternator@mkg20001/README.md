# Alternator

Search the menus of the focused window like a command palette. Press **Super+K**, type a few letters of what you want, and press Enter.

- Words match in any order, and accents and case don't matter.
- The names of parent menus count too: `file exp` finds "File › Export...".
- Arrow keys, Page Up, Page Down, the mouse wheel and clicks work as well. Escape or Super+K closes the palette.

The keyboard shortcut can be changed in the settings.

## What it finds

- **Menu bars:** every enabled entry, including submenus.
- **Hamburger and three-dot menus:** GTK 3 apps list the entries right away; a submenu opens in the palette again. GTK 4 apps, Firefox and Chrome only create these menus when they are opened, so the palette opens them for you.
- **Top bar buttons:** the named buttons at the top of the window. Type `top bar` to list them.

Firefox also fills its menu bar only as you open its menus. Until then, the palette lists and opens the menus themselves.

## If an app has no entries

Menus are read through the desktop's accessibility support.

- **Firefox and Qt apps** only take part while that is on. Enable "Turn on accessibility support" in the settings of this extension, then restart the app. It applies to all apps and can make some of them slower. Turning it off there also turns it off for screen readers and other tools. Removing the extension leaves it on.
- **Chrome and other Chromium-based apps** have to be started with `--force-renderer-accessibility`.
- Some apps don't support accessibility at all.
