# Yubi & Kaji

Two pixel-art rabbits that live on your desktop.

**Yubi** is a cheerful rabbit with an orange scarf and a weakness for carrots. **Kaji** is a ninja rabbit who trains a lot, never gives up, and is hopelessly in love with her.

## Features

- **They live on your windows.** The top of every window is a platform: they hop onto it, sit on the edge, comment on the programs you open, and fall when you close it. When the panel hides, they walk along the bottom of the screen.
- **They power up.** Seven forms for Yubi and four for Kaji. Transformed, they fly, do tricks, and throw giant carrots and spiral orbs. All of it uses up energy; carrots and sleep bring it back.
- **They fight.** Beam struggles, ninja clones, shuriken rain, teleports and a finishing move, with energy bars and anime banners. No two fights are the same.
- **They are in love.** They run to each other, kiss, share carrots, dance, play tag and nap together.
- **They notice what you do.** They dance when music is playing, celebrate when you plug in the charger, warn you when the battery is low, and fall asleep when you are away.
- **They are light.** Everything moves on a single clock that stops when nothing is happening. If the computer is busy, the effects get simpler; on battery, the rabbits calm down.
- **They are discreet.** What they do on their own makes no sound, and they vanish while a window is full screen.

## Playing with them

| You | They |
|---|---|
| Click | enjoy being petted |
| Drag | swing from your pointer; let go to throw them |
| Right-click | get a carrot |
| Scroll up or down | go up or down one form |
| **Super+Y** | hide, or come back |

The settings choose who lives on your desktop, how big they are, what makes a sound, and the shortcut. They also have a button for each thing the rabbits can do together: fight, kiss, hug, share a carrot, dance, play tag and nap.

## In the terminal (optional)

The **Terminal** page of the settings has a button that copies one line for your `~/.bashrc`. With it:

- the rabbits react to how your commands went: a failed one makes Yubi sad, a commit makes her power up, and a long one that finishes deserves a cheer;
- you can talk to them. `yubi help` lists everything; for example, `yubi say "hello"`, `yubi power max`, `yubi fight` or `kaji clones`.

To stop using it, delete that line.

## Requirements

- Cinnamon 5.6 or newer.
- For the sounds: Python 3, and PipeWire or PulseAudio. Linux Mint already has them. The sounds are synthesized on your computer the first time, in the background, and kept in `~/.cache/yubi-pet@yberudev/`. Without Python, the rabbits are silent and everything else works.

## Limitations

- They live on the primary monitor.
- The terminal line is for bash.

## Privacy

Nothing leaves your computer. To type along with you in a terminal, Yubi only learns *that* a key was pressed, never *which* one. The terminal line only tells the rabbits whether a command worked, how long it took, and whether it was a commit or a push, never its text.

## Installation

1. Open **System Settings > Extensions**.
2. In the **Download** tab, look for **Yubi & Kaji** and install it.
3. In the **Manage** tab, select it and click the **+** button.

## Credits

By [yberudev](https://github.com/yberudev), with love for classic anime. The characters, drawings, lettering and sounds are original and made for this extension.
