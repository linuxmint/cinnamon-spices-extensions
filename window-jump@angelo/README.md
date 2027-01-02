# Window Jump by Angelo

A Cinnamon extension that animates a covered window as it comes to the front.
Instead of simply popping up, the windows visibly get out of each other's way: they
swap places only once they no longer overlap, so they never pass through each other.

## Effects

- **Move apart** (default): the two windows slide in opposite directions, then the
  clicked one comes back on top.
- **Push the others away**: the clicked window stays still and throws the covering
  windows aside; they return underneath it.
- **Slide out and back on top**: the other windows stay still while the clicked one
  slides out from underneath and lands on top.

The animation plays only when the window was actually covered by another one.
Dragging a window does not trigger it.

## Settings

| Setting   | Options                                                | Default |
|-----------|--------------------------------------------------------|---------|
| Animation | Move apart, Push the others away, Slide out and back on top | Move apart |
| Direction | Automatic (shortest way), Left or right, Up or down    | Automatic |
| Duration  | 150 to 1000 milliseconds (lower is faster)             | 350 |
| Bounce    | On or off (applies to the outward movement)            | On |

## What's new in 1.9

- The animation is twice as fast by default (350 ms instead of 700 ms).
- The duration can now be set from 150 to 1000 milliseconds.
- The new default also applies when updating: a custom duration must be set again.

## Multilingual

The settings are available in:

- English
- Italian
- French
- Spanish
- German

The language follows your system language.

## Compatibility

Tested on Linux Mint 27 with Cinnamon 6.8.

## Installation

Open **System Settings > Extensions**, go to the **Download** tab, install
**Window Jump by Angelo**, then enable it in the **Manage** tab.
