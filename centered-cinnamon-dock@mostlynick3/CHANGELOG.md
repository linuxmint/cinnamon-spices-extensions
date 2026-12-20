### 1.7
 * Remove grouped-apps/dropdown additions, back to original feature set
 * Fix dock icon flickering: cache panel style to break the style-changed re-apply loop, coalesce style updates, zoom only direct panel children without duplicate tweens

### 1.4
 * Linux Mint 27 / Cinnamon 6.8 support (X11 and Wayland): guard removed 'panel-added' signal, discover new panels via size monitor, avoid panel width/height getters that flood the log on 6.8
 * Fix hidden dock blocking clicks, non-auto-hide panels freezing, workspace-switch invisibility
 * Fix settings defaults flipping on Apply, dead settings migration, unstable panel settings key
 * Track maximized windows, clean up window/menu signal leaks, scale-aware margins


### 1.0
 * Initial release

### 1.1
 * Improve multi-monitor support with automatic panel reinitialization on display changes
 * Fix width calculation using proper preferred width methods, added override for width calculation for Grouped Window List as applet's width doesn't update on window close
 * Reduce CPU usage by skipping style checks on hidden panels, increasing polling intervals, and removing redundant animation callbacks
 * Fix auto-hide toggle logic and panel visibility issues
 * Add dynamic window tracking for better panel updates
 * Improve signal cleanup to prevent memory leaks
 * Add more valid children of panel to show panel on hover, including Grouped Windows List children
 
### 1.2
 * Add support for centering all panel orientations, including left and right panels
 * Add support for panel-speciifc settings, move settings from global to per-panel level
 * Add toggleable indicator showing a navigation-like bar over the dock trigger area
 * Reduce UI stutter from location offset
 * Fix more auto-hide toggle logic and panel visibility issues
 * Add option to zoom in/enlarge panel children on hover
 * Correct tooltips lasting longer than auto-hidden panel
 * Correct global panel theme inheritance
 * Add support for user-configurable minimum dock width
 
### 1.3
 * Harden script to prevent race condition crashes on extension load/Cinnamon load
 * Correct size and trigger zone of side panels, and alignment with side indicators
 * Add and set new default auto hide mode, hide if focused window covers full screen
 * Add welcome modal to new users, offering easy method to enable initial panels
