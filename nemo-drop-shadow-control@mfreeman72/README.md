# Nemo Drop Shadow Control

A Cinnamon extension that controls the shadow behind Nemo desktop icon labels.

The settings page has an on/off toggle and three fine-tuning controls on a **Shadow** tab, plus the label and shadow color selectors on a **Color** tab:

| Setting | Range | What it does |
| --- | --- | --- |
| Enable gradient shadow | on/off | Off restores Nemo's own shadow and hover/selection styling |
| Shadow horizontal distance | −5 to 5 | Horizontal shadow offset |
| Shadow vertical distance | −5 to 5 | Vertical shadow offset |
| Shadow radius | 0 to 10 | Blur radius that turns the shadow into a soft gradient.<br>0 = Nemo default |
| Label text color | any color | Color of the labels (default white), also with the shadow off |
| Shadow color | any color | Color of the shadow (default black) |

## Install

Install it from **System Settings → Extensions → Download**, or from [cinnamon-spices.linuxmint.com](https://cinnamon-spices.linuxmint.com/extensions). Then enable **Nemo Drop Shadow Control** and click the settings button to adjust it to your preferences.

## Notes

- Changes apply automatically. `nemo-desktop` reads its stylesheet only at startup, so a change quits and restarts Nemo. The icons blink for a moment, and open Nemo windows are not touched. The extension never runs two desktops at once, and never starts one while "show desktop icons" is switched off.
- Disabling the extension removes the import line from `gtk.css` and the generated stylesheet.
- The shadow applies to desktop icon labels only, not to labels in Nemo windows.
- `nemo-drop-shadow.css` is generated. Please change the shadow from the settings page, not from the .css file itself. The extension will overwrite any changes.
