# Pill

A small black pill at the top centre of the screen. At rest it shows the clock and the weather. It grows for a few seconds when something happens, and opens when you click it.

- **Weather**: now and the next six hours, for one or two places, and a message when rain is expected within the hour
- **Forecast**: click the weather for the next 3 days in detail (every three hours, rain, wind, sunrise and sunset), click it again for 7 days
- **Calendar**: the current month in the open pill, with arrows for other months
- **Music and video**: title, cover, previous / play / next
- **Notifications**: simple ones appear in the pill. Urgent ones and ones with buttons stay in the usual place
- **Volume and brightness**: a bar in the pill instead of the large one on screen
- **Timer**: 5, 15, 30 or 60 minutes
- **AI coding tools** (off by default): shows when a tool works, waits for you or is finished

The pill hides while a window is in full screen.

## Requirements

The Cinnamon desktop, version 6.6. It does not work on GNOME, KDE or Xfce.

## Settings

Open System Settings > Extensions > Pill and click the gear.

Enter a city (`Oslo`) or your own name with coordinates (`Cabin = 60.1, 9.5`). With no place there is no weather and nothing is requested. If the pill covers the titles of your windows, switch on "Keep windows below the pill".

## Privacy

- The place you enter is sent to [Open-Meteo](https://open-meteo.com) every 15 minutes to get the forecast. The service is free for non-commercial use and needs no account.
- If a music player gives a web address for a cover, that picture is loaded from there.
- Nothing else leaves your computer.

## Status of AI coding tools

When "Status of AI coding tools" is on, the pill reads small files in `$XDG_RUNTIME_DIR/pill/agents/`, for example:

```json
{"name": "My tool", "state": "working", "since": 1767139200, "wm_class": "my-tool"}
```

`state` is `working`, `needs` or `done`, `since` is a Unix time, and `wm_class` (optional) is the window to show on a click. Any program can write such a file. The `tools` folder of the extension has two examples:

- `pill-status.py` for hooks of command line tools such as Claude Code: `pill-status.py Claude working`. Use `working` for `UserPromptSubmit`, `done` for `Stop`, `needs` for `Notification` and `clear` for `SessionEnd`.
- `opencode-pill.js`, a plugin for OpenCode 2. Copy it to `~/.config/opencode/plugins/`.

They store a name and a state only, never the text of a chat.
