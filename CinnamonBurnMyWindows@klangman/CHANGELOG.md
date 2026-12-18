# Changelog

## 1.2.2

* New **Raise** effects: **Broken Glass**, **Snap of Disintegration**, **TRex Attack** and **Venetian Blinds** can now be used as Raise effects. The windows covering the raised window shatter, turn to dust, get clawed to shreds or close like the slats of a blind. Broken Glass, Snap and TRex Attack can animate beyond the bounds of the raised window.
* Fix UI scaling (HiDPI) issues: pixel-based settings and sizes now keep their size when a desktop UI scale is in use. This affects **Aperture Panels** (panel size, borders, the backdrops and the Easter Egg), **Doom**, **Pixel Wheel**, **Pixel Wipe** and **Pixelate**.
* Added the missing "Reset to default" buttons to the **Broken Glass** and **Matrix** effect settings.

## 1.2.1

* Fix Layered effects when desktop scaling is enabled.
* Move the Matrix effect so that it's in alphabetical order.
* Delay starting effects until a window's first frame has been drawn, helps with slow starting applications.

## 1.2.0

* New effects: **Materialize** (by eboye), **Shredder** and **Venetian Blinds** (by Ido Greenfeld), all ported from the Gnome version.
* Added a new **Raise** effect event type using some of the existing effects (up to 8 of them) that activates when a window that was covered (fully or partly) by other windows is raised (e.g. given the focus).
* New **Custom effect settings** which allow users to specify unique effect settings for different event types. e.g. you can have a red Fire effect for window opening and a blue Fire effect for window closing. The "Gear" icon is used for this, which now appears beside all effect types for general events, power events, in the application specific list and the random effect list.
* Improvements to **Aperture Panels**: New **Star Field**, **Nebula** and **Transparent** backdrop options, an Easter Egg (can you spot it?), a more realistic flip animation and I added a command line script you can use to create sound effects using sound files from your copy of Portal 2.
* Improvement to **Morph** effect: Added a new **Pixelate** style option.
* Improvement to **Wormhole** effect: The bounce looks more natural.
* Fix for Layered effects where higher z-order windows were not moving in lock-step during an in-progress animation.
* Fix some compatibility issues with the upcoming Cinnamon 6.8 release.
* The button used to add entries to the Application Specific list is now a window picker: click it, then click any window to add its application to the list.

## 1.1.0

* Added a Cinnamon 6.7.6 branch. This version includes the 5 missing Gnome effect (Broken Glass, Matrix, Paint Brush, Snap of Disintegration and TRex Attack). Cinnamon 6.7.6-unstable has the missing API needed to enable these effects, and this 6.7.6 support will automatically be used in Cinnamon 6.8 when it's released later this year.
* Added three new effects (Aperture Panels, Morph, Wormhole). These effects make use of a new CinnamonBurnMyWindows "Layers" feature that allows effects to manipulate the desktop below the target windows location giving the new effects an additional dimension that was not possible before now.
* Added a new feature to replace the window scaling process which was used to allow some effects (i.e Doom) to expand outside the bounds of the window it applies to. With this new "Canvas" feature over sized effects can operate without the bugs associated with window scaling. This fixes the Doom effect and removed the need for it's "hack" setting. It also allows many of the 5 (previously missing) Gnome effects to work correctly as well as the 2 of the 3 new effects that use the new "Layers" feature.
* Some other minor fixes and some changes to improve maintainability.

## 1.0.4

* Improved the Fire and Mushroom effect settings to be more clean, the custom settings now only show when "custom" is selected in the drop-down list.

* Added Effect settings sound options for each effect, allowing you to setup custom sounds for each effect open/unminimize and close/minimize events.. There are no default effects but you can download sound files and add them to BurnMyWindows.

## 1.0.3

* Fix the location of the icon file used in the About tab of the configuration window.
* Add power management feature: Added a "Power" tab to the configuration window where you can configure BurnMyWindows to use different effects (or no effects at all) when running on battery power and the battery charge stage is below a limit you set. (disabled by default)
* Fix to properly disconnect variable bindings on extension disable / upgrade

## 1.0.2

* Fixed a bug that results in the inability to minimize/unminimze windows after disabling the Burn-My-Windows extension.

## 1.0.1

* Fix Fire and Mushroom effect presets when using a translation of Burn-My-Windows. Note: This fix will reset the prefix settings to default so you will need to reconfigure the extension to use your desired preset if you had previously setup a preset other then the default one.
* Added "Open/Close Edge" and "Open/Close Offset" options under the Magic Lamp effect settings. These options allow you to set the monitor edge location where the Magic Lamp effect will animate from/to for open and close events. The default will be the "Closest edge to mouse pointer" but you can set it to a specific edge and offset. For example, you could direct the animations to towards the Main Menu location. These options only apply to Open/Close events as the minimize/unminimize events will continue to use the location of the windows icon on the window-list as it's source/target location.
* Make the custom scale widget show tooltips when hovering over the widgets label rather than just when hovering the scale bar.

## 1.0.0

Here we are at version 1.0. I had hoped to have the full suite of effects enabled for version 1.0, but that will have to wait for version 1.1 when Cinnamon 6.6 is out 🤞. I wanted to get this release out there since it has two fixes that makes the current feature set work without any major issues, so in that way maybe it is a suitable 1.0 release after all!

* Fixed the Magic Lamp effect to address the window flashing on minimize problem.
* Fixed the problem where no effect is activated when using "Randomized" for the "Unminimize window effect".
* Improved the wording of the Magic Lamp "Type of effect" drop down menu items.

## 0.9.9b

* Fix broken version 0.9.9, I forgot to copy over some changes from my dev branch for 0.9.9

## 0.9.9

* Added a "Reset to default" button for each effect under the "Effect Settings" tab. 
* Added an "Open effect preview window" button to "Effect Settings" tab. It opens a preview window to test out the currently selected effect in the "Show setting for effect" drop down list.
* Added a custom "scale" widget that puts the label, scale, and number in a line to save GUI space. It also "marks" the default value for the setting.
* Fixed the issue where some setting under the "Effect Settings" were not appearing properly after changing the "Show settings for effect" drop-down. It turns out that adding a common element at the end of the effect settings somehow makes the issue disappear. So I didn't really "fix" anything but adding the "Open effect preview window" button at the bottom of the effect settings section has the added benefit of avoiding the issue.
* Added a custom "About page" widget to improve the look of the about tab and changed the URLs to clickable links. Also added a "Report an issue" link and the version number to the about tab.
* Added buttons to set or clear all the random set check boxes.
* Added BMW Gnome version changes to add a random color option to the Fire effect, also added a "Nuclear" preset.
* Added an Doom setting option to manually adjust the target location for the Doom open effect so that people can work-around the Doom effect issue while I work on finding a proper fix.

## 0.9.8

* Added new effects from the Gnome version (Aura Glow, Mushroom, RGB Warp, Team Rocket)
* Added Magic Lap effect based on hermes83/compiz-alike-magic-lamp-effect (same as CinnamonMagicLamp)
* Added the ability to apply effects to the minimize & unminimize events
* Fixed an issue where the window was jumping a pixel to the right post open animation (finally!)
* Added Fire effect presets (5 pre-configured fire setups)
* Changed the Random Effects tab to use a standard List widget
* Moved the Application Specific settings options to it's own tab
* Added a custom color selection widget to save configurator GUI space
* Use WM_CLASS when adding a app specific setting if no app can be found
* Improvements to the Focus effect (from Gnome version)
* Added an "About" tab with credits to the various authors

## 0.9.7

- Added options in the configuration that allows you to define which effects will be used (if any) for dialog windows (i.e. a file open dialog). This allows you to use a more subtle or shorter running effect (i.e focus or glide) for all the dialog windows which are typically opened/closed more frequently.
- Added support for using WM_CLASS names in the "application specific settings" table in the config.
- Added two default "application specific settings" table entries for "VirtualBox" and "VirtualBoxVM. This addresses the Virtualbox issue described in the readme.md

## 0.9.6

* Enabled the "Fire" effect
* Apply a visual fix to "Incinerate" that was fixed in the Gnome extension recently
* Reordered the code to make it a bit easier to maintain

## 0.9.5

* Added a new "Focus" effect by Justin Garza

## 0.9.4

* Fixed an issue that could interfere with other Cinnamon effects by returning true from Cinnamon's _shouldAnimate(). Some effects like Restore and Manximize might occur even when they were disabled in the Cinnamon Effects setting application. Also some BurnMyWindows effect could happen on events other than window open/close events (but I didn't ever see this occur myself).

## 0.9.3

* Fix Randomized effects so that when the Doom effect is enabled under "Random Effects" it can actually be randomly selected for use

## 0.9.2

* Added application specific effect settings that override the default effects setting when a specific application window is opened/closed
* Added a "none" options to the effect drop-down lists which will perform no effect and allow the cinnamon default effect to apply
* Added a button in the General configuration tab which will add an "Application Specific Settings" table entry for the application of the window that last had the focused.

## 0.9.1

* Initial version committed to cinnamon spices
