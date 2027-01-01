# Fancy Zones (`fancy-zones@ben`)

Windows-FancyZones-style window tiling for the Cinnamon desktop.
Drag a window, tap the trigger key, release it inside a zone overlay and the
window snaps into that zone of a guillotine-split grid. Zones are edited
in-place on screen (Super+` opens the editor on this config's hotkey).

## Install (manual)

```
mkdir -p ~/.local/share/cinnamon/extensions
cp -r fancy-zones@ben ~/.local/share/cinnamon/extensions/
```

Then enable it in System Settings -> Extensions -> "Fancy Zones",
or just log out / log back in. No dependencies beyond cinnamon itself.

The bundled `fzkbd` binary is built for x86_64 Linux. To rebuild it:

```
gcc -O2 -o fzkbd fzkbd.c -lX11
```

## Gestures (defaults)

- **Left-drag** a window: move it freely; zone overlays appear once armed
- **Right tap during drag** (or Super tap, depending on the `modifier`
  setting): toggle snap ON/OFF for this drag
- **Release inside a zone** while snap is ON: window snaps into it
- **Release outside / snap OFF**: free placement
- Toggle does not persist across drags: every new drag starts with snap OFF

## Files

- `extension.js` — the whole extension (no other runtime deps)
- `settings-schema.json` — settings GUI schema (modifier, snap-on-release, ...)
- `fzkbd.c` / `fzkbd` — XQueryKeymap poller (50 ms). Cinnamon's XI2 raw
  keyboard events can go deaf mid-session; polling the keymap does not.
- Button (right-click) state comes from the X server pointer *state bits*
  (`XQueryPointer` mask via `global.get_pointer()`), OR-ed with raw
  `xinput test` streams from every slave pointer device discovered at
  spawn time. Raw streams go deaf while a move grab owns the pointer on
  frameless windows (Telegram et al.); the state bits do not.

## Data files (created on first run)

- `~/.config/cinnamon/spices/fancy-zones@ben/zones.json` — zone tree
- `~/.config/cinnamon/spices/fancy-zones@ben/oplog.jsonl` — op log

## Publishing

Submit a pull request to `github.com/linuxmint/cinnamon-spices-extensions`
(one folder per extension, PR title format `fancy-zones@ben: ...`). Once
merged it appears on cinnamon-spices.linuxmint.com and in Cinnamon's
built-in "Get extensions" dialog.