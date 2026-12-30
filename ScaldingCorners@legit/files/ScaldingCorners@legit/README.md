# ScaldingCorners

A Cinnamon extension that prevents accidental Hot Corner activations by requiring a configurable minimum mouse flick velocity, while replacing Cinnamon's default blue ripples with customizable visual effects.

## Features
* **Velocity-Gated Hot Corners:** Blocks slow, accidental cursor drifts into screen corners while allowing intentional fast flicks to trigger immediately.
* **Per-Corner Customization:** Configure global defaults or override each of the 4 corners (**Top-Left, Top-Right, Bottom-Left, Bottom-Right**) individually.
* **7 Built-In Corner Animations:**
  1. Scalding Heat Burst (Dual-Layer Ember Glow)
  2. Shockwave Ring (Single Hollow Pulse)
  3. Triple Sonar Pulse (Staggered Rings)
  4. macOS Corner Bloom (Soft Frosted Aura)
  5. Edge Laser Sweep (Border Accent Lines)
  6. Plasma Implosion (Inward Collapse)
  7. Ember Sparks (Dense Particle Burst)
* **Full Color & Opacity Controls:** Pick any custom color, adjust opacity (`10%–100%`), expansion size, and duration—or toggle custom animations off to keep Cinnamon's default ripples.


## Installation

### Automatic installation (recommended)

Open a terminal and run:

```bash
git clone https://github.com/legitimate-g/ScaldingCorners.git
cd ScaldingCorners
bash install.sh
```

The installer places the extension in:

`~/.local/share/cinnamon/extensions/ScaldingCorners@legit/`

Then open **System Settings > Extensions**, enable **Scalding Corners**, and use its settings button to configure the corners.

### Manual installation

From the cloned or extracted repository directory, run:

```bash
mkdir -p ~/.local/share/cinnamon/extensions/ScaldingCorners@legit
cp -a extension.js metadata.json settings-schema.json icon.png icon.svg \
  ~/.local/share/cinnamon/extensions/ScaldingCorners@legit/
```

Then enable **Scalding Corners** in **System Settings > Extensions**. If it does not appear, log out and back in.
