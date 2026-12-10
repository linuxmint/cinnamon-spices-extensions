# M3 Island

A dynamic-island style header for Cinnamon (Linux Mint), in the spirit of GNOME's Isle extension.

## Install

Open *System Settings → Extensions → Download*, search for **M3 Island**, install it, then turn it on in the *Manage* tab. Updates arrive the same way.

## What it does

- **Closed:** a small black pill (or a notch that curves into the top edge of the screen) with the keyboard language, the clock, and the notification count.
  - Click the language to switch layouts.
  - Click the clock or the bell to jump straight to those pages.
  - The bell gives a little ding swing when a notification arrives.
  - Choose what sits on each side of the clock (Settings > Closed): the keyboard language, the bell with its count, mail with its unread count (taken from the M3 Mint Dock header when it's running), the on-screen keyboard, a screenshot (select an area, all screens, or screen 1/2/3), or nothing.
- **Open:** hover to open it; it stays open while the mouse is over it and half a second after. Scroll to flip pages, or click the dots.
  - **Music** from any player: cover, title, artist, previous / play-pause / next, and a squiggly seek bar like M3 Music's.
  - **Weather:** now, feels-like, humidity, wind and the next few days. It uses the dock's weather when the dock is running.
  - **Microphone, camera and VPN**, with the apps using them. Tap the mic to mute it.
  - **Timer and alarm:** quick-add buttons for the timer, and an alarm you can set once or every day. While either is set, a small red chip beside the closed island shows the countdown or the alarm time. When one goes off, a loud sound loops and a card in the middle of the screen stays until you dismiss it (or +1 min / snooze 5 min).
  - **Gemini timer** from the M3 Gemini desklet, only while one is running or paused.
  - **Calendar:** arrows step through days and months (tap the big date to jump back to today), the events on that day, and **+ Add event**, which saves to your Mint calendar the same way the dock does. There's also a shortcut to your calendar app.
  - **System:** OS, host, CPU, kernel and uptime; CPU and GPU temperatures, CPU and memory use; screenshot buttons (whole screen, or drag a box), the same as the M3 Mint Dock header's, saved to Pictures/Screenshots and copied to the clipboard.
  - **Clipboard:** Recent and Favourites tabs (tap ☆ to keep a copy, tap a row to copy it again) and an on-screen keyboard button. With the dock running, the favourites are the dock's.
  - **Notifications:** the newest two. Swipe one left or right to clear it (Material 3 style: it lifts, a red strip shows underneath, and the next one slides up into its place), or use Clear all.

Right-click the island for its settings:

- Shape and colours: black, white, the dock's colour, or your own (the accent follows the M3 Mint Dock's theme, or your Mint colour, unless you pick your own), size and position.
- Whether it slides away from windows and whether it shows over full-screen apps.
- The clock format and which pages appear.

## With the M3 Mint Dock

The island runs on its own, but if the M3 Mint Dock is running too, they share:

- The notification list.
- The clipboard history.
- The dock's on-screen keyboard.

Without the dock, the island keeps its own lists and uses Cinnamon's on-screen keyboard. To use the island instead of the dock's top header, turn the header off in the dock's preferences.

## Optional helpers

- `pactl` (pulseaudio-utils) for the microphone tile.
- `nvidia-smi` for NVIDIA GPU temperatures.

## Troubleshooting

If it doesn't appear, check `~/.xsession-errors` for lines starting with `M3 Island`.
