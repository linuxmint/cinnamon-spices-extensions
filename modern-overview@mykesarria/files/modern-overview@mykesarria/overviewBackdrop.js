"use strict";
// overviewBackdrop.js - The wallpaper source and the shader dim/veil behind
// Overview. The Overview owns the scene actors; this owns the shared
// Meta.Background, the per-monitor actors whose shader brightness and
// vignette replace the tint while clones move, and the timeline driving them.
const Clutter = imports.gi.Clutter;
const Meta = imports.gi.Meta;
const Gio = imports.gi.Gio;
const Main = imports.ui.main;
const Mainloop = imports.mainloop;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const Lifecycle = Extension.lifecycle;
const Constants = Extension.constants;
// Meta.Background styles (CDesktopEnums.BackgroundStyle / BackgroundShading).
const WALLPAPER_STYLES = { none: 0, wallpaper: 1, centered: 2, scaled: 3, stretched: 4, zoom: 5, spanned: 6 };
const WALLPAPER_SHADING = { solid: 0, vertical: 1, horizontal: 2 };
var OverviewBackdrop = class OverviewBackdrop {
    constructor(host) {
        this._wallpaper = null;
        this.wallpaperSettings = null;
        this._wallpaperSettingsId = 0;
        this._wallpaperLoadId = 0;
        this._decoding = null;
        this.dimActors = [];
        this._dimContainer = null;
        // Cinnamon 6.8 path: the actors are compositor backgrounds over black,
        // dimmed through their own opacity instead of a vignette shader.
        this.opacityDim = false;
        this.dimLevel = 0;
        this._dimTimeline = null;
        this.veilPending = false;
        // Windows scene is backed by the shader dim alone (dark themes).
        this.dimOnly = false;
        this._host = host;
    }
    get animating() {
        return this._dimTimeline !== null;
    }
    setupWallpaper() {
        // Meta.Background/BackgroundActor are compositor-agnostic (GNOME Shell
        // uses them on Wayland too); only X11BackgroundActor is X11-specific.
        if (typeof Meta.Background !== 'function' || typeof Meta.BackgroundActor !== 'function')
            return;
        try {
            const settings = new Gio.Settings({ schema_id: 'org.cinnamon.desktop.background' });
            this.wallpaperSettings = settings;
            this._wallpaperSettingsId = settings.connect('changed', () => this._queueWallpaper());
            this._loadWallpaper();
        }
        catch (e) {
            this.releaseWallpaper();
        }
    }
    // Choosing a wallpaper writes several keys, and "changed" fires for each.
    // Decode the final one once.
    _queueWallpaper() {
        if (this._wallpaperLoadId)
            return;
        this._wallpaperLoadId = Mainloop.idle_add(() => {
            this._wallpaperLoadId = 0;
            this._loadWallpaper();
            return false;
        });
    }
    // Meta.Background decodes through Muffin's shared image cache off the
    // main thread; loading at enable keeps the first opening from waiting.
    // Until a new picture is decoded, which takes seconds on slow machines,
    // it paints a flat color: keep the previous one meanwhile.
    _loadWallpaper() {
        const settings = this.wallpaperSettings;
        if (!settings)
            return;
        const color = (value) => {
            const match = /^#?([0-9a-f]{6})/i.exec(value.trim());
            const n = match ? parseInt(match[1], 16) : 0;
            return new Clutter.Color({ red: (n >> 16) & 255, green: (n >> 8) & 255, blue: n & 255, alpha: 255 });
        };
        this._cancelDecoding();
        try {
            const background = new Meta.Background({ meta_display: global.display });
            const shading = WALLPAPER_SHADING[settings.get_string('color-shading-type')] ?? 0;
            const primary = color(settings.get_string('primary-color'));
            if (shading === 0)
                background.set_color(primary);
            else
                background.set_gradient(shading, primary, color(settings.get_string('secondary-color')));
            const style = WALLPAPER_STYLES[settings.get_string('picture-options')] ?? WALLPAPER_STYLES.zoom;
            const uri = settings.get_string('picture-uri');
            if (style !== WALLPAPER_STYLES.none && uri) {
                const file = Gio.File.new_for_uri(uri);
                background.set_file(file, style);
                const image = this._wallpaper && Meta.BackgroundImageCache?.get_default().load(file);
                if (image && !image.is_loaded()) {
                    const loadedId = image.connect('loaded', () => {
                        this._cancelDecoding();
                        this._useWallpaper(background);
                    });
                    this._decoding = { image, loadedId };
                    return;
                }
            }
            this._useWallpaper(background);
        }
        catch (e) {
            this._wallpaper = null;
        }
    }
    _useWallpaper(background) {
        this._wallpaper = background;
        if (this.opacityDim)
            return;
        // Overview may be open: its actors still paint the previous picture.
        for (const actor of this.dimActors) {
            if (!actor.is_finalized?.())
                actor.set_background(background);
        }
    }
    _cancelDecoding() {
        if (this._decoding)
            Lifecycle.disconnect(this._decoding.image, this._decoding.loadedId);
        this._decoding = null;
    }
    releaseWallpaper() {
        this._cancelDecoding();
        if (this.wallpaperSettings && this._wallpaperSettingsId)
            Lifecycle.disconnect(this.wallpaperSettings, this._wallpaperSettingsId);
        Lifecycle.removeSource(this._wallpaperLoadId);
        this._wallpaperLoadId = 0;
        this.wallpaperSettings = null;
        this._wallpaperSettingsId = 0;
        this._wallpaper = null;
    }
    // The wallpaper of the scene, one actor per monitor, or null when this
    // Cinnamon has none that can be dimmed.
    createDimmableBackground() {
        const opacityDim = typeof Meta.Background !== 'function';
        const actors = this._monitorWallpapers(opacityDim);
        if (!actors.length || actors.length !== Main.layoutManager.monitors.length) {
            actors.forEach(Lifecycle.destroy);
            return null;
        }
        const container = opacityDim
            ? new Clutter.Actor({ background_color: new Clutter.Color({ red: 0, green: 0, blue: 0, alpha: 255 }) })
            : new Clutter.Actor();
        for (const actor of actors)
            container.add_actor(actor);
        this.stopDim();
        this._dimContainer = container;
        this.dimActors = actors;
        this.opacityDim = opacityDim;
        this.dimLevel = 0;
        return container;
    }
    // Cinnamon 6.6 shades its background actor in its own shader. Muffin 6.8
    // dropped Meta.Background; its per-monitor background (a layer-shell
    // clone on Wayland, the root pixmap on X11) has a dim-factor property
    // that paints nothing. Drawn over opaque black, the actor's own opacity
    // scales the wallpaper exactly as the shader brightness did. A plain
    // blend: with the default offscreen redirect nothing is rendered to an
    // intermediate buffer. There is no vignette on this path.
    _monitorWallpapers(opacityDim) {
        const wallpaper = this._wallpaper;
        const dim = Extension.theme.backdropDim();
        const actors = [];
        try {
            Main.layoutManager.monitors.forEach((monitor, index) => {
                let actor;
                if (opacityDim) {
                    actor = Meta.create_background_for_monitor?.(global.display, index);
                    // On X11 it stacks two copies of the root pixmap, the upper
                    // one fading a new wallpaper in. Blended over black both
                    // add up: too bright, and every pixel painted twice.
                    const layers = actor && !Meta.is_wayland_compositor() ? actor.get_children() : [];
                    if (layers.length === 2)
                        layers[0].hide();
                }
                else if (wallpaper && typeof Meta.BackgroundActor === 'function') {
                    const shaded = new Meta.BackgroundActor({ meta_display: global.display, monitor: index });
                    shaded.set_background(wallpaper);
                    // Brightness is a vignette-shader uniform; sharpness 0 is a plain dim.
                    if (dim.brightness < 1 || dim.vignette > 0)
                        shaded.set_vignette(true, 1, 0);
                    actor = shaded;
                }
                if (!actor)
                    return;
                actors.push(actor);
                actor.set_position(monitor.x, monitor.y);
                actor.set_size(monitor.width, monitor.height);
            });
        }
        catch (e) {
            actors.forEach(Lifecycle.destroy);
            return [];
        }
        return actors;
    }
    // The monitors changed under the scene. Its wallpaper follows at once:
    // the rest of the layout may wait for a drop or for the end of a close,
    // and Muffin looks the monitor of each actor up on every frame.
    followMonitors() {
        const container = this._dimContainer;
        if (!container || container.is_finalized?.())
            return;
        const actors = this._monitorWallpapers(this.opacityDim);
        if (!actors.length) {
            // Not a single monitor for now: keep the scene as it is, unpainted.
            for (const actor of this.dimActors)
                actor.hide();
            return;
        }
        container.destroy_all_children();
        for (const actor of actors)
            container.add_actor(actor);
        this.dimActors = actors;
        this.setDimLevel(this.dimLevel);
    }
    stopDim() {
        const timeline = this._dimTimeline;
        this._dimTimeline = null;
        if (timeline) {
            try {
                timeline.stop();
            }
            catch (e) { }
        }
    }
    setDimLevel(level) {
        this.dimLevel = level;
        if (!this.dimActors.length)
            return;
        const dim = Extension.theme.backdropDim();
        const brightness = 1 - (1 - dim.brightness) * level;
        for (const actor of this.dimActors) {
            if (actor.is_finalized?.())
                continue;
            if (this.opacityDim) {
                actor.opacity = Math.round(255 * brightness);
                continue;
            }
            const shaded = actor;
            shaded.brightness = brightness;
            shaded.vignette_sharpness = dim.vignette * level;
        }
    }
    // Shader uniforms are not implicitly animatable, so a timeline drives them.
    _runDimTimeline(duration, mode, step, onDone) {
        this.stopDim();
        const time = Main.animations_enabled ? Constants.animationTime(Math.max(0, duration)) : 0;
        if (time <= 0) {
            step(1);
            onDone?.();
            return;
        }
        const timeline = new Clutter.Timeline({ duration: time });
        timeline.set_progress_mode(mode);
        timeline.connect('new-frame', () => {
            if (this._dimTimeline === timeline)
                step(timeline.get_progress());
        });
        timeline.connect('completed', () => {
            if (this._dimTimeline !== timeline)
                return;
            this._dimTimeline = null;
            step(1);
            onDone?.();
        });
        this._dimTimeline = timeline;
        timeline.start();
    }
    animateDim(target, duration, mode, onDone) {
        const from = this.dimLevel;
        if (from === target || !this.dimActors.length) {
            this.stopDim();
            this.setDimLevel(target);
            onDone?.();
            return;
        }
        this._runDimTimeline(duration, mode, progress => this.setDimLevel(from + (target - from) * progress), onDone);
    }
    // Dim level under a tint of the given opacity such that the transmitted
    // wallpaper, b·(1 - veil·alpha), moves linearly from the dimmed start (b0)
    // to the veiled end (1 - veil). Measured natively, this keeps the mean
    // brightness flat through the swap instead of bulging mid-way.
    dimForVeil(alpha) {
        const dim = Extension.theme.backdropDim();
        if (dim.brightness >= 1)
            return 0;
        const transmitted = dim.brightness + ((1 - dim.veil) - dim.brightness) * alpha;
        const brightness = Math.min(1, transmitted / Math.max(0.01, 1 - dim.veil * alpha));
        return (1 - brightness) / (1 - dim.brightness);
    }
    // Trades the translucent tint for the shader dim (or back) as one curve.
    animateVeil(target, duration, mode, onDone) {
        const shade = this._host.shade();
        if (shade)
            Lifecycle.removeTransitions(shade);
        const from = (Number(shade?.opacity) || 0) / 255;
        const apply = (alpha) => {
            if (shade && !shade.is_finalized?.())
                shade.opacity = Math.round(alpha * 255);
            this.setDimLevel(this.dimForVeil(alpha));
        };
        this._runDimTimeline(duration, mode, progress => apply(from + (target - from) * progress), onDone);
    }
    windowsVeiled() {
        return Extension.theme.backdropDim().brightness >= 1;
    }
    // The settled backdrop of every view: the theme veil when the shader dim
    // cannot provide it (no dimmable wallpaper, solid lightweight backdrop,
    // light themes), otherwise the shader dim alone.
    staticBackdropVeiled() {
        return !this.dimActors.length || this._host.solidWindowBackdrop() || this.windowsVeiled();
    }
    // Static views take their final backdrop at once: the full veil (Apps,
    // Search, light themes) or the shader dim alone (dark Windows view).
    settleBackdrop(veiled) {
        this.veilPending = false;
        this.dimOnly = !veiled && this.dimActors.length > 0;
        this.stopDim();
        this.setDimLevel(this.dimOnly ? 1 : 0);
        const shade = this._host.shade();
        if (shade) {
            Lifecycle.removeTransitions(shade);
            shade.opacity = this.dimOnly ? 0 : 255;
        }
    }
    // The theme turned light or dark while the scene is on screen: its dim and
    // veil were chosen for the other one. `opening` says the previews are
    // still moving, and the end of that motion settles the backdrop.
    darknessChanged(opening) {
        if (!this.dimActors.length)
            return;
        const dim = Extension.theme.backdropDim();
        if (!this.opacityDim) {
            for (const actor of this.dimActors)
                actor.set_vignette(dim.brightness < 1 || dim.vignette > 0, 1, 0);
        }
        if (!opening) {
            this.settleBackdrop(this.staticBackdropVeiled());
            return;
        }
        this.veilPending = this.windowsVeiled();
        this.dimOnly = !this.veilPending;
        this.setDimLevel(this.dimLevel);
    }
    releaseDimScene() {
        this.veilPending = false;
        this.dimOnly = false;
        this.stopDim();
        this._dimContainer = null;
        this.dimActors = [];
        this.opacityDim = false;
        this.dimLevel = 0;
    }
};
