# Seasonal Desktop Overlay

A native Linux Mint Cinnamon (6.x, X11) extension that renders subtle, click-through seasonal weather and ambient effects above all windows, with occluded-free window-top awareness.

## Features

- **Click-through overlay:** Fullscreen `St.DrawingArea` on `Main.uiGroup` with `reactive: false`, `can_focus: false`, and `track_hover: false` — never intercepts clicks, hover, or keyboard focus.
- **Window-top awareness:** Tracks visible, non-maximized `NORMAL` windows on the active workspace (excluding `skip_taskbar`, fullscreen, override-redirect, and `nemo-desktop` helper windows), clipping occluded portions behind higher windows.
- **Four seasonal renderers:**
  - **Winter (Snow):** Rotating 6-point crystal snowflakes (3 variants) mixed with distant snow specks, sine-wave drift, 1D heightmap accumulation on window tops and monitor bottoms, pass-through flakes so windows don't fully block snow below, and drag-reactive snow spilling that re-accumulates on lower windows.
  - **Fall (Leaves):** Multi-colored Bézier autumn leaves with midrib veins, tumbling/flutter animation, occasional wind gusts, pass-through leaves, and brief resting/sliding on window tops.
  - **Spring (Rain):** Angled translucent rain streaks with pass-through drops and subtle splash droplets on window tops and monitor bottoms.
  - **Summer (Fireflies):** Warm yellow-green and amber radial-gradient fireflies with smooth meandering wander paths, asynchronous pulsing, outer-edge/lower-half spawn bias, and brief optional landings on window tops.
- **Auto by calendar date:** Automatically selects the season based on the current month (Meteorological Northern Hemisphere).
- **Performance & safety:** Configurable FPS cap (20 / 30 / 45 / 60), optional auto-pause when a fullscreen window is focused, `cr.$dispose()` on every repaint, and full signal/timer/actor teardown on `disable()`.

## Configuration

Open **System Settings → Extensions → Seasonal Desktop Overlay → Configure**:

| Setting | Default | Description |
| --- | --- | --- |
| Seasonal mode | `Auto (by calendar date)` | `Auto`, `Winter`, `Spring`, `Summer`, `Fall`, or `Off` |
| Opacity / intensity | `50%` | Overall visibility (`10%–100%`) |
| Particle density | `45%` | Active particle count (`10%–100%`) |
| Frame rate cap | `30 FPS` | `20`, `30`, `45`, or `60` FPS |
| Window-top interaction | On | Toggle accumulation, splashes, resting, and landing |
| Pause on fullscreen window | On | Auto-pause when a fullscreen window is focused |

## Development Install

```bash
./install.sh
pkill -HUP cinnamon
```

Enable **Seasonal Desktop Overlay** in **System Settings → Extensions**.

## Packaging for Distribution

Build a release archive under `dist/`:

```bash
./package.sh
```

End-user installation from the archive:

```bash
unzip -o dist/seasonal-overlay@ianinit-v1.0.0.zip -d ~/.local/share/cinnamon/extensions/
pkill -HUP cinnamon
```

### Publishing to Cinnamon Spices

When submitting to `linuxmint/cinnamon-spices-extensions`:

1. Place the extension files under `seasonal-overlay@ianinit/files/seasonal-overlay@ianinit/`.
2. Include `info.json`, `README.md`, and a square `icon.png` (`64×64` or `128×128`) at `seasonal-overlay@ianinit/`.
3. Set a real repository URL in `metadata.json` (`"url"`).

## Debugging

```bash
tail -n 50 ~/.xsession-errors | grep -i seasonal-overlay
```

Or open Melange (Looking Glass) via `Alt+F2` → `lg` → **Log**.
