// xl-Powdered Sugar Animated Icons
//
// Adds hover and click animations to the icons of Cinnamon's own Panel
// Launchers, Grouped Window List and Window List applets, without replacing
// them, and optionally to Show Desktop and the menu button beside them.
// For each running applet it attaches an animation to every icon (hover
// tracking, icon and launch come from the applet itself), and re-attaches
// when that applet rebuilds its icons.

const AppletManager = imports.ui.appletManager;
const Main = imports.ui.main;
const Settings = imports.ui.settings;
const St = imports.gi.St;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Gtk = imports.gi.Gtk;
const Clutter = imports.gi.Clutter;
const Pango = imports.gi.Pango;
const Cinnamon = imports.gi.Cinnamon;
const Cogl = imports.gi.Cogl;
const GObject = imports.gi.GObject;
const DND = imports.ui.dnd;
const Gettext = imports.gettext;

const UUID = "xl-powdered-sugar@xlcheese";
Gettext.bindtextdomain(UUID, GLib.get_home_dir() + "/.local/share/locale");
function _(str) { return Gettext.dgettext(UUID, str); }

const LOG = "xl-Powdered Sugar: ";
const PREVIEW_DELAY_MS = 350;  // on the zoom this long before we open its thumbnail ourselves
const SCAN_RETRY_MS = [0, 500, 1500, 4000];   // look for new applets again after these times
function logError(e) { global.logError(LOG + e); }

const POLL_MS = 40;          // pointer check interval while the pointer is off the panel icon
const POLL_MISSES = 2;       // checks in a row outside the hover area before the zoom closes
const HOVER_MARGIN = 2;      // px added around the hover area
const TIP_DELAY_MS = 400;    // tooltip delay
const TIP_GAP = 6;           // px between the zoomed icon's tip and the tooltip

// Grow animation styles. The shrink always uses the smooth curve.
const STYLES = {
    "smooth":  { mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC, timeFactor: 1.0, fadeMs: 100 },
    "bouncy":  { mode: Clutter.AnimationMode.EASE_OUT_BACK,     timeFactor: 1.4, fadeMs: 60 },
    "elastic": { mode: Clutter.AnimationMode.EASE_OUT_ELASTIC,  timeFactor: 2.0, fadeMs: 60 },
    // Spin keeps turning while hovered (see SPIN_RPM); its grow uses the smooth curve.
    "spin":    { mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC, timeFactor: 1.0, fadeMs: 100 },
    "flip":    { mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC, timeFactor: 1.0, fadeMs: 0, minMs: 450 },
    // Fisheye follows the pointer instead of playing a timed animation.
    "fisheye": { mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC, timeFactor: 1.0, fadeMs: 100 }
};

const FISHEYE_TICK_MS = 16;      // pointer check / update interval while active
const FISHEYE_FOLLOW_MS = 60;    // how quickly sizes follow the pointer (time constant, x speed)
const FISHEYE_EXIT_MISSES = 3;   // ticks outside the area before shrinking back
const FISHEYE_ART_UP = 0.2;      // share of the zoom at which an icon switches to its large drawing
const FISHEYE_ART_DOWN = 0.1;    // ... and back to its small drawing
// Neighbor lift (Smooth, Bouncy, Elastic): icons near the pointer rise a little.
const NUDGE_STYLES = ["smooth", "bouncy", "elastic"];
const NUDGE_REACH = 1.5;         // in icons from the pointer: zero lift beyond this
const SHRINK_MODE = Clutter.AnimationMode.EASE_IN_OUT_CUBIC;
const SHRINK_FADE_MS = 100;
// Watchdog for a shrink that has stalled (seen when zipping across many icons).
const WATCH_MS = 50;          // check interval while shrinking
const WATCH_STILL = 2;        // checks without movement before stepping in
const WATCH_FIRST_MS = 40;    // first check: the shrink must have started moving
const RESCUE_MS = 100;        // quick shrink used to recover

// Click animations: length (ms at Normal speed, scaled like the zoom) and size.
const CLICK_MS = { press: 280, pulse: 320, hop: 560, ripple: 520, jello: 650 };
const CLICK_TICK_MS = 16;
const PRESS_DEPTH = 0.16;     // share the icon dips by
const PULSE_SWELL = 0.14;     // share it swells by
const HOP_HEIGHT = 0.28;      // of the zoomed icon's size
const JELLO_AMOUNT = 0.2;     // first squash
const RIPPLE_GROW = 0.55;     // the copy grows by this share as it fades
const PUSH_KICK = 1.0;        // Spin: a click adds this to the spin's kick (x set speed)
const PREVIEW_GUARD_MS = 100; // a thumbnail we kept open: how often to check it should close
const FOLLOW_MS = 32;         // while a copy shows: does its panel icon move?
const DRAG_CHECK_MS = 50;      // checks while a drag is on and just after it
const DRAG_SETTLE_MS = 300;   // after a drop, before looking at which icon is hovered

const SPEED = { "fastest": 0.6, "faster": 0.8, "normal": 1.0, "slower": 1.25, "slowest": 1.6 };

// Spin: steady turning speed while hovered, by animation speed.
const SPIN_RPM = { "fastest": 120, "faster": 80, "normal": 50, "slower": 30, "slowest": 20 };
const SPIN_TICK_MS = 16;
// How each speed feels, from heavy and steady (Fastest) to light and easily
// pushed (Slowest). Fastest and Slowest were tuned by hand; the others are
// evenly in between.
//   upMs:     time constant of the spin-up (fast at first, then leveling off)
//   weight, damp, friction: spin-down physics (see below)
//   flickRef: pointer speed (px/s) that gives the set speed
const SPIN_FEEL = {
    "fastest": { upMs: 100, weight: 7,    damp: 2.5,  friction: 2.5,  flickRef: 700 },
    "faster":  { upMs: 90,  weight: 5.75, damp: 2.25, friction: 2.25, flickRef: 650 },
    "normal":  { upMs: 80,  weight: 4.5,  damp: 2,    friction: 2,    flickRef: 600 },
    "slower":  { upMs: 70,  weight: 3.25, damp: 1.75, friction: 1.75, flickRef: 550 },
    "slowest": { upMs: 60,  weight: 2,    damp: 1.5,  friction: 1.5,  flickRef: 500 },
};
// Spin-down: the icon behaves like a wheel with a light weight at the bottom.
//   accel = -WEIGHT*sin(angle) - DAMP*v/(1+|v|/DAMP_FADE) - FRICTION*tanh(v)   (radians, seconds)
// Fast spins coast on; once it can't get over the top it falls back and settles upright.
const SPIN_DAMP_FADE = 3;      // damping is weaker at high speed, so fast spins coast longer
const SPIN_STEP_S = 0.004;     // physics step
const SPIN_DIR_MIN_PX = 3;      // pointer travel needed to read the spin direction
const SPIN_DIR_WAIT_MS = 120;   // give up waiting for movement after this (keep last direction)
// Flick: how fast the pointer was moving when it came in sets an extra kick,
// which fades back to the set speed.
const FLICK_MIN = 0.5;          // slow approach: half the set speed at first
const FLICK_MAX = 3;            // fast flick: up to 3x ...
const FLICK_MAX_RPM = 240;      // ... but never faster than this
const FLICK_FADE_MS = 700;      // time constant for the kick to fade
const SPIN_MAX_DOWN_S = 12;     // safety limit

function lookupAppInfo(id) {
    id = id.trim();
    if (!id) return null;
    try {
        if (id.startsWith("/"))
            return Gio.DesktopAppInfo.new_from_filename(id);
        if (!id.endsWith(".desktop"))
            id += ".desktop";
        return Gio.DesktopAppInfo.new(id);
    } catch (e) {
        return null;
    }
}

function easeOutQuad(t) { return 1 - (1 - t) * (1 - t); }
function easeOutCubic(t) { return 1 - Math.pow(1 - t, 3); }
function easeOutBounce(t) {
    const n = 7.5625, d = 2.75;
    if (t < 1 / d) return n * t * t;
    if (t < 2 / d) { t -= 1.5 / d; return n * t * t + 0.75; }
    if (t < 2.5 / d) { t -= 2.25 / d; return n * t * t + 0.9375; }
    t -= 2.625 / d; return n * t * t + 0.984375;
}

function ease(actor, mode, duration, props) {
    actor.save_easing_state();
    actor.set_easing_mode(mode);
    actor.set_easing_duration(Math.max(0, Math.round(duration)));
    actor.set_easing_delay(0);
    for (let k in props) actor[k] = props[k];
    actor.restore_easing_state();
}

function nowMs() {
    return GLib.get_monotonic_time() / 1000;
}

function unionRect(a, b) {
    if (!a) return b;
    if (!b) return a;
    return { x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1),
             x2: Math.max(a.x2, b.x2), y2: Math.max(a.y2, b.y2) };
}

// Lift shadow: while an icon zooms it casts a soft shadow of its own shape
// toward the panel, as if lifted off it toward the viewer. None at rest.
const SHADOW_DIST = 11;          // px toward the panel at full zoom
const SHADOW_DARK_LIGHT = 0.25;  // darkness on a light panel ...
const SHADOW_DARK_DARK = 0.80;   // ... and on a dark one; in between by the panel's lightness
const SHADOW_ART = 32;           // the shape is made at this size, blurred, then drawn larger
const SHADOW_PAD = 10;           // px of room around it for the blur
const SHADOW_BLUR = 3;           // box blur radius (three passes: close to a Gaussian)
const _shadowCache = new Map();

// Black shape of a picture with an alpha channel, sharp and blurred, as two
// Clutter.Images of (SHADOW_ART + 2 * SHADOW_PAD) px.
function shadowImages(key, alphaAt) {
    if (_shadowCache.has(key)) return _shadowCache.get(key);
    const N = SHADOW_ART, P = SHADOW_PAD, W = N + 2 * P;
    let a = new Float32Array(W * W);
    for (let y = 0; y < N; y++)
        for (let x = 0; x < N; x++)
            a[(y + P) * W + x + P] = alphaAt(x, y);
    const toImage = alpha => {
        const buf = new Uint8Array(W * W * 4);
        for (let i = 0; i < W * W; i++) buf[i * 4 + 3] = Math.max(0, Math.min(255, Math.round(alpha[i] * 255)));
        const img = new Clutter.Image();
        img.set_data(buf, Cogl.PixelFormat.RGBA_8888_PRE, W, W, W * 4);
        return img;
    };
    const sharp = toImage(a);
    const r = SHADOW_BLUR, k = 1 / (2 * r + 1);
    let b = new Float32Array(W * W);
    for (let pass = 0; pass < 3; pass++) {
        for (let y = 0; y < W; y++)          // across
            for (let x = 0; x < W; x++) {
                let sum = 0;
                for (let d = -r; d <= r; d++) { const xx = x + d; if (xx >= 0 && xx < W) sum += a[y * W + xx]; }
                b[y * W + x] = sum * k;
            }
        for (let y = 0; y < W; y++)          // down
            for (let x = 0; x < W; x++) {
                let sum = 0;
                for (let d = -r; d <= r; d++) { const yy = y + d; if (yy >= 0 && yy < W) sum += b[yy * W + x]; }
                a[y * W + x] = sum * k;
            }
    }
    const out = { sharp, blur: toImage(a), pad: P / N };
    if (_shadowCache.size > 200) _shadowCache.clear();
    _shadowCache.set(key, out);
    return out;
}

// The shape of a themed icon, or null.
function iconShadowImages(gicon) {
    if (!gicon) return null;
    let key = null;
    try { key = gicon.to_string(); } catch (e) {}
    if (key && _shadowCache.has(key)) return _shadowCache.get(key);
    try {
        const info = Gtk.IconTheme.get_default().lookup_by_gicon(gicon, SHADOW_ART, Gtk.IconLookupFlags.FORCE_SIZE);
        if (!info) return null;
        let pb = info.load_icon();
        if (!pb) return null;
        if (pb.get_width() !== SHADOW_ART || pb.get_height() !== SHADOW_ART)
            pb = pb.scale_simple(SHADOW_ART, SHADOW_ART, imports.gi.GdkPixbuf.InterpType.BILINEAR);
        const px = pb.get_pixels(), rs = pb.get_rowstride(), n = pb.get_n_channels(), alpha = pb.get_has_alpha();
        return shadowImages(key || ("icon:" + Math.random()), (x, y) => alpha ? px[y * rs + x * n + 3] / 255 : 1);
    } catch (e) {
        return null;
    }
}

// A rounded square: for pictures we can't read (a window's own picture).
function tileShadowImages() {
    const N = SHADOW_ART, m = N * 0.08, r = N * 0.2;
    return shadowImages("tile", (x, y) => {
        const cx = Math.max(m + r, Math.min(N - m - r, x + 0.5)), cy = Math.max(m + r, Math.min(N - m - r, y + 0.5));
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        return Math.max(0, Math.min(1, r - d + 0.5));
    });
}

// How dark the shadow is over this panel: lighter on light panels.
function panelShadowDarkness(panel) {
    let rgb = null;
    try {
        const c = panel.actor.get_theme_node().get_background_color();
        const al = c.alpha / 255, under = 40;    // see-through: assume a darkish desktop under it
        rgb = [c.red, c.green, c.blue].map(v => v * al + under * (1 - al));
    } catch (e) {}
    if (!rgb) return (SHADOW_DARK_LIGHT + SHADOW_DARK_DARK) / 2;
    const lum = c => {
        const f = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
        return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
    };
    // Perceived lightness, between a light (228) and a dark (57) gray panel.
    const l = Math.cbrt(lum(rgb)), lo = Math.cbrt(lum([57, 57, 59])), hi = Math.cbrt(lum([228, 228, 228]));
    const t = Math.max(0, Math.min(1, (l - lo) / (hi - lo)));
    return SHADOW_DARK_DARK + (SHADOW_DARK_LIGHT - SHADOW_DARK_DARK) * t;
}

class ZoomLauncher {
    // item: adapter for one icon of a Cinnamon applet (see panelLauncherItem,
    // groupItem): actor (tracks hover), icon (measured, hidden while zoomed),
    // gicon, name, launch(); optional attach/detach, zonePress/zoneRelease,
    // menu (a popup menu that must stay above the zoom), ownTooltip.
    constructor(applet, item) {
        this.applet = applet;
        this.item = item;
        this.appName = item.name || "";
        this.gicon = item.gicon || null;
        this.state = "idle"; // idle | in | out
        this.zone = null;
        this.zoneRect = null;
        this.hoverRect = null;
        this._misses = 0;
        this._tipId = 0;
        this._pollId = 0;
        this._paintId = 0;
        this._frameId = 0;
        this._timerId = 0;
        this._spunOver = false;

        const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        this._builtFor = applet.iconSize + "/" + applet.zoomSize;
        const rest = this._restSize(), zoom = this._zoomSize();

        // How to switch between the panel-size and zoom-size drawings.
        const mode = applet.artworkMode;
        this.matchArtwork = mode === "match";
        // The panel shows the window's own picture (no themed icon to draw it
        // larger from): the applet draws that picture for us at zoom size.
        this._winIcon = false;
        try { this._winIcon = !!(item.hasWindowIcon && item.hasWindowIcon()); } catch (e) {}
        if (this._winIcon) this.blend = "instant";
        else if (mode === "fade") this.blend = "fade";
        else if (mode === "instant" || mode === "match") this.blend = "instant";
        else this.blend = this._analyseArtwork(rest, zoom, sf);

        // Use the Cinnamon applet's own button and icon.
        this.matchArtwork = false;
        this.actor = item.actor;
        this.iconBox = item.icon;       // measured for placing the zoom
        this.icon = item.icon;
        if (item.attach) item.attach(applet);
        // The applet may destroy the icon at any time (an app's last window
        // closed): let go at once.
        this._actorDestroyId = this.actor.connect("destroy", () => {
            this._actorDestroyId = 0;
            this.destroy();
            if (applet._queueSync) applet._queueSync();
        });

        // Zoom copy: a container scaled as a whole. Inside it the zoom-size drawing
        // (ovBig) and, when the drawings differ, the panel-size drawing stretched to
        // the same box (ovSmall). Both always line up exactly.
        // The container grows from the panel edge; the spinner inside it turns around
        // the icon's center (Spin and Flip).
        this.overlay = new Clutter.Actor({ reactive: false, opacity: 0, visible: false });
        this.spinner = new Clutter.Actor();
        this.spinner.set_pivot_point(0.5, 0.5);
        // Click animations move this layer, so they add to the zoom and the spin.
        this.clicker = new Clutter.Actor();
        this.overlay.add_child(this.clicker);
        this.clicker.add_child(this.spinner);
        this._clickId = 0;
        this._ripple = null;
        this.ovSmall = null;
        this.ovBig = null;
        this._buildDrawings();
        Main.uiGroup.add_child(this.overlay);

        this.overlay.connect("transitions-completed", () => {
            if (this.state === "out") {
                if (!this._atRest()) this._rescueShrink("shrink ended while still zoomed");
                else if (this._spinId) this._outScaleDone = true;   // wait for the spin to stop
                else this._finishOut();
            } else if (this.state === "in") {
                this._debugEnd("grow");
            }
        });
        this.spinner.connect("transitions-completed", () => {
            // A full turn is the same as no turn: reset so nothing turns back later.
            if (this.state === "in") this._resetRotation();
        });
        // Flip: switch drawings at the moment the icon is edge-on, where it can't be seen.
        const onAngle = () => {
            if (this.state !== "in" || this._spunOver || !this.ovSmall) return;
            const a = Math.max(this.spinner.rotation_angle_x, this.spinner.rotation_angle_y);
            if (a >= 90) {
                this._spunOver = true;
                this.ovBig.opacity = 255;
                this.ovSmall.opacity = 0;
            }
        };
        this.spinner.connect("notify::rotation-angle-y", onAngle);
        this.spinner.connect("notify::rotation-angle-x", onAngle);

        this._hoverId = this.actor.connect("notify::hover", () => this._onHover());
        // "event", not "captured-event": on press Cinnamon's launchers grab the
        // pointer (for dragging), and a grabbed release skips the capture phase.
        // Connected before the press-time drag handler, so it runs first.
        this._capturedId = this.actor.connect("event", (actor, event) => {
            if (event.type() === Clutter.EventType.BUTTON_RELEASE && event.get_button() === 1)
                this._clicked();
            return Clutter.EVENT_PROPAGATE;
        });
        // Cinnamon's own drag (reordering): every effect stops the moment it starts.
        this._dragSource = item.draggable || null;
        this._dragBeginId = 0;
        if (this._dragSource && this.applet.ext) {
            const ext = this.applet.ext;
            this._dragBeginId = this._dragSource.connect("drag-begin", () => ext.dragBegin());
        }
        // Clicks on the panel icon are handled by Cinnamon's launcher.
        if (applet.hideThemeHover && this.actor.hover)
            this.actor.remove_style_pseudo_class("hover");
        this._initTip(applet);
    }

    _onHover() {
        if (!this.actor) return;
        // Keep the theme's hover highlight from being drawn behind the zoom:
        // the launcher still knows it's hovered, the theme just isn't told.
        if (this.applet.hideThemeHover && this.actor.hover)
            this.actor.remove_style_pseudo_class("hover");
        // During a drag and just after a drop nothing animates.
        if (this.applet.dragHold) return;
        if (this.applet.zoomStyle === "fisheye") {
            if (this.actor.hover) {
                this._zoomEntered = false;
                this._watchPreview();
                this.applet.fisheyeStart();
            } else if (this.applet._fe) {
                this.applet._fisheyeMenuSync(true, false);
            }
            return;
        }
        if (this.actor.hover) {
            try { if (this.item.onHover) this.item.onHover(); } catch (e) {}
            this._watchPreview();
            this._stopPoll();
            this._zoomEntered = false;   // back on the icon: the applet knows
            // Where the pointer came in: Spin reads its direction from this.
            this._enterPoint = global.get_pointer();
            this._enterTime = nowMs();
            this.zoomIn();
            this.applet.nudgeStart();
        } else if (this.state === "in") {
            this._startPoll();
        }
    }

    _initTip(applet) {
        // Own tooltip, styled by the theme, that rides on the tip of the zoomed icon.
        this.tip = null;
        if (applet.showTooltips && this.item.ownTooltip !== false) {
            // Named like Cinnamon's own panel tooltips, so the theme styles it the same.
            this.tip = new St.Label({ name: "Tooltip", style_class: "tooltip", text: this.appName,
                                      reactive: false, opacity: 0 });
            Main.uiGroup.add_child(this.tip);
            this.tip.hide();
            for (let p of ["scale-x", "scale-y", "translation-x", "translation-y"])
                this.overlay.connect("notify::" + p, () => this._placeTip());
        }
    }

    // One drawing of the icon at the given size.
    _makeDrawing(size) {
        let a = null;
        if (this._winIcon) {
            try { a = this.item.windowIcon(size); } catch (e) { a = null; }
            if (a && !(a instanceof St.Icon)) a.set_size(size, size);
        }
        if (!a) {
            a = new St.Icon({ icon_size: size });
            this._applyIcon(a);
            // Symbolic icons take their color from the theme: the panel icon's.
            try { if (this.item.iconStyle) a.style = this.item.iconStyle(); } catch (e) {}
        }
        return a;
    }

    // The zoom-size drawing (ovBig) and, when the drawings differ, the
    // panel-size one (ovSmall), inside the spinner.
    _buildDrawings() {
        if (this.ovSmall) this.ovSmall.destroy();
        if (this.ovBig) this.ovBig.destroy();
        this.ovSmall = null;
        const rest = this._restSize(), zoom = this._zoomSize();
        if (this.blend === "fade" && !this._winIcon) {
            this.ovSmall = this._makeDrawing(rest);
            this.ovSmall.set_pivot_point(0, 0);
            this.spinner.add_child(this.ovSmall);
        }
        this.ovBig = this._makeDrawing(zoom);
        this._smoothWhenLoaded(this.ovBig);
        this.spinner.add_child(this.ovBig);   // on top of ovSmall
    }

    // What the copy follows when the panel moves. Items that measure their
    // picture: the picture (on hover the applet can lay it out anew, the Menu
    // centers its new picture a moment later). Others: the button (the
    // applets' own click animations scale the icon).
    _followPos() {
        if (this.item.measure && !this.item.followButton) {
            const r = this._picRect();
            return [r.x, r.y];
        }
        return this.actor.get_transformed_position();
    }

    // Size of this icon at rest and zoomed. Joined applets can have their own
    // icon size (a symbolic Menu icon is smaller): they zoom by the same
    // percentage from their own size.
    _restSize() {
        try {
            // Joined applets: the size the picture is really drawn at (a
            // theme can draw a symbolic icon at another size than asked).
            if (this.item.ownSize) {
                const m = this._measured();
                if (m !== this.iconBox && m.mapped) {
                    const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor;
                    const w = Math.round(this._picRect().w / sf);
                    if (w > 0) return w;
                }
                const s = this.item.ownSize();
                if (s > 0) return s;
            }
        } catch (e) {}
        return this.applet.iconSize;
    }

    // The drawings were made before the picture's size was known for sure:
    // match them to the sizes used now.
    _fitDrawings(rest, zoom) {
        const fit = (d, size) => {
            if (!d) return;
            if (d instanceof St.Icon) { if (d.icon_size !== size) d.icon_size = size; }
            else d.set_size(size, size);
        };
        fit(this.ovBig, zoom);
        fit(this.ovSmall, rest);
    }

    // ---- lift shadow ------------------------------------------------------------

    _setupShadow(big) {
        if (!this.applet.liftShadow) { this._dropShadow(); return; }
        let imgs = null;
        if (!this._winIcon) imgs = iconShadowImages(this.gicon);
        if (!imgs) imgs = tileShadowImages();
        if (!this._shadow) {
            const box = new Clutter.Actor({ reactive: false, opacity: 0 });
            box.set_pivot_point(0.5, 0.5);
            const sharp = new Clutter.Actor({ reactive: false });
            const blur = new Clutter.Actor({ reactive: false });
            for (let l of [sharp, blur]) {
                l.set_content_scaling_filters(Clutter.ScalingFilter.TRILINEAR, Clutter.ScalingFilter.LINEAR);
                box.add_child(l);
            }
            this.overlay.insert_child_below(box, this.clicker);
            // Turns with the icon (Spin, Flip).
            const binds = ["rotation-angle-x", "rotation-angle-y", "rotation-angle-z"].map(p =>
                this.spinner.bind_property(p, box, p, GObject.BindingFlags.SYNC_CREATE));
            const update = () => this._updateShadow();
            const ids = [];
            for (let p of ["scale-x", "translation-x", "translation-y"])
                ids.push([this.overlay, this.overlay.connect("notify::" + p, update)]);
            for (let p of ["scale-x", "scale-y", "translation-x", "translation-y"])
                ids.push([this.clicker, this.clicker.connect("notify::" + p, update)]);
            this._shadow = { box, sharp, blur, binds, ids };
        }
        const sh = this._shadow;
        sh.sharp.set_content(imgs.sharp);
        sh.blur.set_content(imgs.blur);
        const full = big * (1 + 2 * imgs.pad), off = -big * imgs.pad;
        sh.box.set_size(big, big);
        for (let l of [sh.sharp, sh.blur]) { l.set_size(full, full); l.set_position(off, off); }
        sh.dark = panelShadowDarkness(this.applet.panel);
        this._updateShadow();
    }

    // Follows the zoom every frame: how high the icon is decides how far,
    // how soft and how dark its shadow is.
    _updateShadow() {
        const sh = this._shadow;
        if (!sh || !this.overlay) return;
        const ov = this.overlay, c = this.clicker;
        const s0 = this.startScale || 1, s = ov.scale_x || 1, big = ov.width;
        const lifted = Math.abs(ov.translation_x) + Math.abs(ov.translation_y);   // lift, screen px
        let g = s0 < 0.999 ? (s - s0) / (1 - s0) : (this.lift > 0 ? lifted / this.lift : 0);
        g = Math.max(0, Math.min(1.2, g));
        const hop = Math.abs(c.translation_x) + Math.abs(c.translation_y);        // clicker units
        const hopShare = big > 0 ? hop / (HOP_HEIGHT * big) : 0;
        const H = Math.min(1.2, g + hopShare * 0.8);
        const a = sh.dark * Math.min(1, H / 0.25) * (1 - 0.35 * Math.min(1, H));
        if (a < 0.004) { sh.box.opacity = 0; return; }
        sh.box.opacity = Math.round(255 * a);
        const mix = Math.min(1, H * 1.4);          // sharp near the panel, soft higher up
        sh.sharp.opacity = Math.round(255 * (1 - mix));
        sh.blur.opacity = Math.round(255 * mix);
        // Toward the panel, in screen px: the distance, plus most of the lift
        // (the shadow stays nearer the panel than the icon), less a little of
        // a hop (the icon hops, its shadow stays down).
        const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const toPanel = SHADOW_DIST * sf * H + 0.7 * lifted - 0.2 * hop * s;
        const d = toPanel / s;                     // into the copy's own (scaled) units
        let dx = 0, dy = 0;
        switch (this.applet.orientation) {
            case St.Side.TOP:   dy = -d; break;
            case St.Side.LEFT:  dx = -d; break;
            case St.Side.RIGHT: dx = d; break;
            default:            dy = d; break;
        }
        sh.box.translation_x = dx;
        sh.box.translation_y = dy;
        const grow = 1 + 0.06 * H;
        sh.box.set_scale(grow * c.scale_x, grow * c.scale_y);
    }

    _dropShadow() {
        const sh = this._shadow;
        if (!sh) return;
        this._shadow = null;
        for (let b of sh.binds) { try { b.unbind(); } catch (e) {} }
        for (let [o, id] of sh.ids) { try { o.disconnect(id); } catch (e) {} }
        try { sh.box.destroy(); } catch (e) {}
    }

    _zoomSize() {
        const a = this.applet, r = this._restSize();
        if (r === a.iconSize) return a.zoomSize;
        return Math.max(r, Math.round(r * a.zoomSize / a.iconSize));
    }

    // Where the panel icon's picture is drawn on screen: { x, y, w, h }.
    // Read from allocations, which stay valid while a relayout is pending (a
    // hover style change queues one; sizes would then read as preferred sizes).
    _picRect() {
        const rectOf = a => {
            const [x, y] = a.get_transformed_position();
            const [w, h] = a.get_transformed_size();
            return { x, y, w, h };
        };
        let m = null;
        try { m = this.item.measure ? this.item.measure() : null; } catch (e) {}
        if (!m || !m.mapped) return rectOf(this.iconBox);
        try {
            const [mx, my] = m.get_transformed_position();
            const mb = m.get_allocation_box();
            let r = { x: mx, y: my, w: mb.x2 - mb.x1, h: mb.y2 - mb.y1 };
            if (m instanceof St.Icon) {
                // The picture inside. A symbolic icon gets a new picture when
                // the hover style recolors it; until that one is laid out, it
                // will be centered at its own size.
                const pic = m.get_first_child();
                if (pic && pic.has_allocation()) {
                    const pb = pic.get_allocation_box();
                    r = { x: mx + pb.x1, y: my + pb.y1, w: pb.x2 - pb.x1, h: pb.y2 - pb.y1 };
                } else if (pic) {
                    const [, , nw, nh] = pic.get_preferred_size();
                    if (nw > 0 && nh > 0)
                        r = { x: mx + Math.floor((r.w - nw) / 2), y: my + Math.floor((r.h - nh) / 2), w: nw, h: nh };
                }
            }
            // A Cinnamon.Slicer draws its child moved to align it in the box:
            // a child taller than the box is drawn higher (cinnamon-slicer.c).
            for (let c = m, p = m.get_parent(); p && c !== this.actor; c = p, p = p.get_parent()) {
                if (!(p instanceof Cinnamon.Slicer)) continue;
                let xa = St.Align.MIDDLE, ya = St.Align.MIDDLE;
                try { [xa, ya] = p.get_alignment(); } catch (e) {}
                const f = a => a === St.Align.START ? 0 : a === St.Align.END ? 1 : 0.5;
                const sb = p.get_allocation_box(), cb = c.get_allocation_box();
                r.x += Math.trunc(0.5 + f(xa) * ((sb.x2 - sb.x1) - (cb.x2 - cb.x1)));
                r.y += Math.trunc(0.5 + f(ya) * ((sb.y2 - sb.y1) - (cb.y2 - cb.y1)));
                break;
            }
            if (r.w > 0 && r.h > 0) return r;
        } catch (e) {
            this._debug("picture measure failed: " + e);
        }
        return rectOf(this.iconBox);
    }

    // Where the panel icon is drawn: the applet's own icon inside its box when
    // it says so (Window List: the box can be a pixel taller than the icon).
    _measured() {
        try {
            let m = this.item.measure ? this.item.measure() : null;
            // An St.Icon can be given more room than its picture (themes pad
            // it, Menu stretches it to the panel): measure the picture itself.
            if (m instanceof St.Icon) {
                const pic = m.get_first_child();
                if (pic && pic.mapped && pic.width > 0 && pic.height > 0) m = pic;
            }
            if (m && m.mapped && m.width > 0 && m.height > 0) return m;
        } catch (e) {}
        return this.iconBox;
    }

    // The applet can swap an icon's picture after we attached (GWL: a new
    // window's icon arrives a moment later): use the picture it shows now.
    _refreshIcon() {
        if (!this.ovBig) return;
        let win = false;
        try { win = !!(this.item.hasWindowIcon && this.item.hasWindowIcon()); } catch (e) {}
        if (win !== this._winIcon) {
            this._debug("icon picture changed (" + (win ? "window's own" : "themed") + "): new zoom drawings");
            this._winIcon = win;
            if (win) this.blend = "instant";
            if (!win && this.item.liveGicon) {
                try { this.gicon = this.item.liveGicon() || this.gicon; } catch (e) {}
            }
            this._buildDrawings();
            return;
        }
        if (win || !this.item.liveGicon) return;   // a window picture follows the window
        let g = null;
        let same = false;
        try {
            g = this.item.liveGicon();
            same = !g || g === this.gicon || (!!this.gicon && this.gicon.equal(g));
        } catch (e) { same = true; }
        if (same) return;
        this._debug("icon picture changed: updating the zoom copy");
        this.gicon = g;
        this._applyIcon(this.ovBig);
        if (this.ovSmall) this._applyIcon(this.ovSmall);
    }

    _applyIcon(icon) {
        if (this.gicon) icon.gicon = this.gicon;
        else icon.icon_name = "application-x-executable";
    }

    // Do the panel-size and zoom-size drawings look the same? "instant" if so,
    // "fade" if the theme has separate drawings (or if we can't tell).
    _analyseArtwork(rest, zoom, sf) {
        if (zoom <= rest) return "instant";
        try {
            if (!this.gicon) return "instant";
            const theme = Gtk.IconTheme.get_default();
            const flags = Gtk.IconLookupFlags.FORCE_SIZE;
            const a = theme.lookup_by_gicon_for_scale(this.gicon, rest, sf, flags);
            const b = theme.lookup_by_gicon_for_scale(this.gicon, zoom, sf, flags);
            const fa = a ? a.get_filename() : null;
            const fb = b ? b.get_filename() : null;
            if (!fa || !fb) {
                this._debug("artwork: not found in theme -> fade");
                return "fade";
            }
            if (fa === fb) {
                this._debug("artwork: same drawing (" + fa + ") -> instant");
                return "instant";
            }
            // Two drawings: cross-fade between them (no file reads here, so the
            // panel never waits on the disk).
            this._debug("artwork: " + fa + " vs " + fb + " -> fade");
            return "fade";
        } catch (e) {
            this._debug("artwork check failed (" + e + ") -> fade");
            return "fade";
        }
    }

    // Mipmapped minification so a large icon drawn small looks clean, not jagged.
    _smooth(icon) {
        try {
            for (let c of icon.get_children())
                c.set_scaling_filters(Clutter.ScalingFilter.TRILINEAR, Clutter.ScalingFilter.LINEAR);
        } catch (e) {}
    }

    _smoothWhenLoaded(icon) {
        try { icon.connect("actor-added", () => this._smooth(icon)); } catch (e) {}
        this._smooth(icon);
    }

    _setTimer(ms, cb) {
        this._clearTimer();
        this._timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(0, Math.round(ms)), () => {
            this._timerId = 0;
            cb();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearTimer() {
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }
    }

    // Clicked in the zone above the panel: launch through Cinnamon's applet.
    launch() {
        if (this.state !== "fisheye") this.zoomOut();
        try {
            this.item.launch();
        } catch (e) {
            logError("launch failed: " + e);
        }
    }

    // Popups of the Cinnamon applet (window thumbnails) stay above the zoom.
    // The zoom sits above the panel. Cinnamon puts a panel's popup menus *under*
    // the panel, so an open menu (Grouped Window List thumbnails) is lifted to
    // the top instead, to stay above the zoom. (Going under the menu put the zoom
    // under the panel too: the icon vanished.)
    _keepUnder(a) {
        try {
            const menu = this.item && this.item.menu ? this.item.menu() : null;
            this._watchMenu(menu);
            if (menu && menu.isOpen) { this._raiseMenu(menu); this._pushMenu(menu); }
        } catch (e) {}
    }

    // Move the open menu out past the zoomed icon, so both can be seen.
    _pushMenu(menu) {
        const m = menu.actor;
        if (!m || !this.zoneRect) return;
        const [dx, dy] = this._menuShift();
        m.translation_x = dx;
        m.translation_y = dy;
    }

    _menuShift() {
        const r = this.zoneRect;
        if (!r) return [0, 0];
        switch (this.applet.orientation) {
            case St.Side.TOP:   return [0, r.y2 - r.y1];
            case St.Side.LEFT:  return [r.x2 - r.x1, 0];
            case St.Side.RIGHT: return [-(r.x2 - r.x1), 0];
            default:            return [0, -(r.y2 - r.y1)];
        }
    }

    // A hover preview that is a tooltip of the applet's own (Window List
    // thumbnails): when it shows while we're zoomed, lift it above the zoom and
    // move it out past it, like a menu.
    // The applet hides it when the pointer leaves its button: while the
    // pointer is on our zoom above the panel, keep it open instead.
    _watchPreview() {
        const pv = this._preview();
        if (!pv || pv._xlpsWrapped || typeof pv.show !== "function" || typeof pv.hide !== "function") return;
        const show = pv.show, hide = pv.hide;
        pv._xlpsWrapped = true;
        pv.show = (...args) => {
            const r = show.apply(pv, args);
            try { this._placePreview(pv); } catch (e) {}
            return r;
        };
        pv.hide = (...args) => {
            let keep = false;
            try { keep = this._keepPreview(pv); } catch (e) {}
            if (keep) {
                this._guardPreview(pv);
                return undefined;
            }
            this._stopPreviewGuard();
            return hide.apply(pv, args);
        };
        this._previews = this._previews || [];
        this._previews.push(pv);
    }

    // We kept the thumbnail open when the applet closed it, so the applet
    // considers it closed and won't close it again. Watch it ourselves: once
    // the pointer is neither on the zoom (still zoomed) nor back on the button,
    // close it, whatever path the pointer or the zoom took.
    _guardPreview(pv) {
        if (this._pvGuardId) return;
        this._pvGuardId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, PREVIEW_GUARD_MS, () => {
            if (!pv.visible || this.state === "gone") { this._pvGuardId = 0; return GLib.SOURCE_REMOVE; }
            let keep = false, onButton = false;
            try {
                keep = this._previewZoomed() && this._pointerPastPanel() && this._pointerIn(this.hoverRect);
                onButton = this._pointerOnButton();
            } catch (e) {}
            if (keep) return GLib.SOURCE_CONTINUE;
            this._pvGuardId = 0;
            // Back on its button: the applet looks after it again (and closes it on leave).
            if (!onButton) {
                try {
                    if (typeof pv._hide === "function") pv._hide();
                    else pv.hide();
                } catch (e) {}
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _stopPreviewGuard() {
        if (this._pvGuardId) {
            GLib.source_remove(this._pvGuardId);
            this._pvGuardId = 0;
        }
    }

    // Is the pointer on this icon's button (by position, not by crossing events)?
    _pointerOnButton() {
        if (!this.actor) return false;
        const [bx, by] = this.actor.get_transformed_position();
        const [bw, bh] = this.actor.get_transformed_size();
        return this._pointerIn({ x1: bx, y1: by, x2: bx + bw, y2: by + bh });
    }

    _preview() {
        try { return this.item.preview ? this.item.preview() : null; } catch (e) { return null; }
    }

    // Is this the zoomed icon the pointer is on (Fisheye: the one in focus)?
    // Fisheye: the icon whose button the pointer is on (its thumbnail is the
    // one open; near the button's far end another icon can be in focus), or
    // the one in focus when the pointer is up on the zooms.
    _previewZoomed() {
        if (this.state === "in" || this.state === "click") return true;
        if (this.state !== "fisheye") return false;
        if (this.actor && this.actor.has_pointer) return true;
        return !!this.applet._fe && this.applet._fe.focus === this;
    }

    // Is the pointer off the panel, on the far side from the screen edge?
    _pointerPastPanel() {
        const box = this.applet.actor;
        if (!box) return false;
        const [bx, by] = box.get_transformed_position();
        const [bw, bh] = box.get_transformed_size();
        const [px, py] = global.get_pointer();
        switch (this.applet.orientation) {
            case St.Side.TOP:   return py >= by + bh;
            case St.Side.LEFT:  return px >= bx + bw;
            case St.Side.RIGHT: return px < bx;
            default:            return py < by;
        }
    }

    _keepPreview(pv) {
        if (!pv.visible || !this._previewZoomed()) return false;
        // A click or key press closes it as usual.
        let ev = null;
        try { ev = Clutter.get_current_event(); } catch (e) {}
        if (ev) {
            const t = ev.type();
            if (t !== Clutter.EventType.LEAVE && t !== Clutter.EventType.ENTER &&
                t !== Clutter.EventType.MOTION) {
                this._previewClosed = true;     // and we don't reopen it
                return false;
            }
        }
        return this._pointerPastPanel() && this._pointerIn(this.hoverRect);
    }

    _placePreview(pv) {
        const act = pv.actor;
        if (!act || !this.overlay) return;
        if (!this._previewZoomed()) { act.translation_x = 0; act.translation_y = 0; return; }
        const parent = act.get_parent();
        if (parent) parent.set_child_above_sibling(act, null);
        this._pushMenu({ actor: act });
    }

    // While zoomed (from the follow timer): keep the thumbnail out past the
    // zoom, also when it opened before the icon had grown; open it when the
    // pointer went straight up onto the zoom before it had opened.
    _syncPreview() {
        this._watchPreview();       // Fisheye: icons reached on the zooms only
        const pv = this._preview();
        if (!pv || !pv._xlpsWrapped || !pv.actor) return;
        if (pv.visible && this.state === "fisheye" && !this._previewZoomed() && !this.actor.has_pointer) {
            this._closePreview();       // Fisheye moved on to another icon
            return;
        }
        if (pv.visible) {
            const [dx, dy] = this._previewZoomed() ? this._menuShift() : [0, 0];
            if (pv.actor.translation_x !== dx || pv.actor.translation_y !== dy) this._placePreview(pv);
            return;
        }
        if (this._previewClosed || !this._previewZoomed() || this.actor.has_pointer) return;
        if (nowMs() - (this._zoomedAt || 0) < PREVIEW_DELAY_MS) return;
        if (this._pointerPastPanel() && this._pointerIn(this.hoverRect)) {
            try { pv.show(); } catch (e) {}
        }
    }

    // The zoom has ended: close a thumbnail we kept open (unless the pointer
    // is back on the button, where the applet looks after it).
    _closePreview() {
        const pv = this._preview();
        if (!pv || !pv._xlpsWrapped || !pv.visible) return;
        if (this._pointerOnButton()) return;
        try {
            if (typeof pv._hide === "function") pv._hide();
            else pv.hide();
        } catch (e) {}
    }

    _unwatchPreviews() {
        this._stopPreviewGuard();
        for (let pv of (this._previews || [])) {
            try {
                delete pv.show;              // back to the class's own
                delete pv.hide;
                delete pv._xlpsWrapped;
                if (pv.actor) { pv.actor.translation_x = 0; pv.actor.translation_y = 0; }
            } catch (e) {}
        }
        this._previews = [];
    }

    _unpushMenu(menu) {
        if (!menu || !menu.actor) return;
        try { menu.actor.translation_x = 0; menu.actor.translation_y = 0; } catch (e) {}
    }

    _raiseMenu(menu) {
        const m = menu.actor;
        const parent = m ? m.get_parent() : null;
        if (parent) parent.set_child_above_sibling(m, null);
    }

    _watchMenu(menu) {
        if (menu === this._menu) return;
        this._unwatchMenu();
        if (!menu) return;
        this._menu = menu;
        if (menu.actor) {
            this._menuActor = menu.actor;
            this._menuLeaveId = menu.actor.connect("leave-event", () => {
                this._onMenuLeft();
                GLib.idle_add(GLib.PRIORITY_HIGH, () => { this._onMenuLeft(); return GLib.SOURCE_REMOVE; });
                return Clutter.EVENT_PROPAGATE;
            });
        }
        this._menuOpenId = menu.connect("open-state-changed", (mm, open) => {
            if (!open) { this._unpushMenu(menu); return; }
            // Cinnamon stacks the menu as it opens: lift it once that's done.
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                if (this._menu === menu && menu.isOpen &&
                    this.state !== "idle" && this.state !== "gone") {
                    this._raiseMenu(menu);
                    this._pushMenu(menu);
                }
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    // The pointer left the thumbnails. The applet closes them 50 ms later unless
    // told the pointer is still on the icon: if it is on the zoom or in the gap,
    // say so now rather than at our next check (which could come too late).
    _onMenuLeft() {
        if (!this.overlay || this.state === "idle" || this.state === "gone") return;
        if (this._pointerInMenu()) return;          // only moved within the menu
        if (this.applet.zoomStyle === "fisheye") {
            if (this.applet._fisheyeMenuSync) this.applet._fisheyeMenuSync(true, true);
            return;
        }
        if (this.state !== "in") return;
        if (this._pointerIn(this.hoverRect) || this._pointerIn(this._bridgeRect())) {
            this._onZoom = true;
            this._zoomEnter();
        }
    }

    _unwatchMenu() {
        this._unpushMenu(this._menu);
        try { if (this._menuOpenId) this._menu.disconnect(this._menuOpenId); } catch (e) {}
        this._menuOpenId = 0;
        try { if (this._menuLeaveId) this._menuActor.disconnect(this._menuLeaveId); } catch (e) {}
        this._menuLeaveId = 0;
        this._menuActor = null;
        this._menu = null;
    }

    // ---- tooltip --------------------------------------------------------------

    _tipWanted() {
        try { return !this.item.tipWanted || this.item.tipWanted(); } catch (e) { return true; }
    }

    _scheduleTip() {
        if (!this.tip || !this._tipWanted()) return;
        this._cancelTip();
        this._tipId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TIP_DELAY_MS, () => {
            this._tipId = 0;
            if (this.state !== "in" && this.state !== "fisheye") return GLib.SOURCE_REMOVE;
            this._showTipNow();
            return GLib.SOURCE_REMOVE;
        });
    }

    _showTipNow() {
        if (!this.tip || !this._tipWanted()) return;
        if (this.item.tipText) {
            try { this.tip.text = this.item.tipText() || this.appName; } catch (e) {}
        }
        this._cancelTip();
        this.tip.show();
        Main.uiGroup.set_child_above_sibling(this.tip, null);
        this._placeTip();
        ease(this.tip, Clutter.AnimationMode.EASE_OUT_QUAD, 150, { opacity: 255 });
    }

    _tipShowing() {
        return this.tip !== null && this.tip.visible;
    }

    _cancelTip() {
        if (this._tipId) {
            GLib.source_remove(this._tipId);
            this._tipId = 0;
        }
    }

    _hideTip() {
        this._cancelTip();
        if (this.tip) {
            this.tip.remove_all_transitions();
            this.tip.opacity = 0;
            this.tip.hide();
        }
    }

    // Keep the tooltip just beyond the tip of the zoomed icon, wherever it is.
    _placeTip() {
        const tip = this.tip;
        if (!tip || !tip.visible || !this.overlay) return;
        const [x, y] = this.overlay.get_transformed_position();
        const [w, h] = this.overlay.get_transformed_size();
        const [, , tw, th] = tip.get_preferred_size();
        let tx, ty;
        switch (this.applet.orientation) {
            case St.Side.TOP:   tx = x + w / 2 - tw / 2; ty = y + h + TIP_GAP; break;
            case St.Side.LEFT:  tx = x + w + TIP_GAP;    ty = y + h / 2 - th / 2; break;
            case St.Side.RIGHT: tx = x - TIP_GAP - tw;   ty = y + h / 2 - th / 2; break;
            default:            tx = x + w / 2 - tw / 2; ty = y - TIP_GAP - th; break;
        }
        // Keep it on screen.
        let m = null;
        try { m = Main.layoutManager.findMonitorForActor(this.actor); } catch (e) {}
        const mx = m ? m.x : 0, my = m ? m.y : 0;
        const mw = m ? m.width : global.stage.width, mh = m ? m.height : global.stage.height;
        tx = Math.max(mx, Math.min(tx, mx + mw - tw));
        ty = Math.max(my, Math.min(ty, my + mh - th));
        tip.set_position(Math.round(tx), Math.round(ty));
    }

    // ---- pointer tracking -----------------------------------------------------
    // Poll the pointer position while it is off the panel icon. A click-catching
    // zone is only added once the pointer actually moves into the raised icon.

    _pointerIn(r) {
        if (!r) return false;
        const [px, py] = global.get_pointer();
        return px >= r.x1 && px < r.x2 && py >= r.y1 && py < r.y2;
    }

    // Screen rect of this icon's open popup menu (thumbnails), or null.
    _menuRect() {
        let menu = null;
        try { menu = this.item.menu ? this.item.menu() : null; } catch (e) {}
        if (!menu || !menu.isOpen || !menu.actor || !menu.actor.visible) return null;
        const [x, y] = menu.actor.get_transformed_position();
        const [w, h] = menu.actor.get_transformed_size();
        return { x1: x, y1: y, x2: x + w, y2: y + h };
    }

    _pointerInMenu() {
        return this._pointerIn(this._menuRect());
    }

    // While the menu is open: the zoom, the menu and everything between them,
    // so the pointer can cross the gap slowly.
    _bridgeRect() {
        const m = this._menuRect();
        return m ? unionRect(this.hoverRect, m) : null;
    }

    // Tell the applet the pointer is (still) on this icon, though it's on the zoom.
    _zoomEnter() {
        this._zoomEntered = true;
        try { if (this.item.zoomEnter) this.item.zoomEnter(); } catch (e) {}
    }

    _pointerInZoneRect() {
        return this._pointerIn(this.zoneRect);
    }

    _otherLauncherHovered() {
        return this.applet.launchers.some(l => l !== this && l.actor.hover);
    }

    // The whole zoomed icon (inside and outside the panel) plus the panel icon.
    _computeHoverRect(ox, oy, big, lift) {
        let x1 = ox, y1 = oy, x2 = ox + big, y2 = oy + big;
        switch (this.applet.orientation) {
            case St.Side.TOP:   y2 += lift; break;
            case St.Side.LEFT:  x2 += lift; break;
            case St.Side.RIGHT: x1 -= lift; break;
            default:            y1 -= lift; break;
        }
        const [bx, by] = this.actor.get_transformed_position();
        const [bw, bh] = this.actor.get_transformed_size();
        x1 = Math.min(x1, bx); y1 = Math.min(y1, by);
        x2 = Math.max(x2, bx + bw); y2 = Math.max(y2, by + bh);
        const m = HOVER_MARGIN;
        return { x1: Math.floor(x1 - m), y1: Math.floor(y1 - m), x2: Math.ceil(x2 + m), y2: Math.ceil(y2 + m) };
    }

    _startPoll() {
        if (this._pollId) return;
        this._misses = 0;
        const check = () => {
            if (this.state !== "in") { this._pollId = 0; return GLib.SOURCE_REMOVE; }
            if (this.actor.hover) { this._pollId = 0; return GLib.SOURCE_REMOVE; }
            if (this._otherLauncherHovered()) {
                // Moved onto a neighbor (it zooms itself).
                this._pollId = 0;
                this.zoomOut();
                this._zoomLeft();
                return GLib.SOURCE_REMOVE;
            }
            if (this._pointerInMenu()) {
                // On the thumbnails: the zoom stays (they belong to this icon).
                this._misses = 0;
                this._onZoom = false;
                return GLib.SOURCE_CONTINUE;
            }
            // Off the thumbnails but in the gap next to them: as good as on the zoom.
            // (Slow moves sit in the gap long enough for the applet to close them.)
            if (this._pointerIn(this.hoverRect) || this._pointerIn(this._bridgeRect())) {
                this._misses = 0;
                if (this._pointerInZoneRect()) this._ensureZone();
                if (!this._onZoom) {
                    // Off the panel icon but on its zoom: the applet should act as
                    // if the pointer were still on the icon (keep thumbnails open).
                    this._onZoom = true;
                    this._zoomEnter();
                }
                return GLib.SOURCE_CONTINUE;
            }
            this._onZoom = false;
            if (++this._misses < POLL_MISSES) return GLib.SOURCE_CONTINUE;
            this._pollId = 0;
            this.zoomOut();
            this._zoomLeft();
            return GLib.SOURCE_REMOVE;
        };
        this._onZoom = false;
        if (check() === GLib.SOURCE_REMOVE) return;
        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, check);
    }

    // We told the applet the pointer was still on its icon: now it isn't.
    _zoomLeft() {
        if (!this._zoomEntered) return;
        this._zoomEntered = false;
        try { if (this.item.zoomLeave) this.item.zoomLeave(); } catch (e) {}
    }

    _stopPoll() {
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
    }

    _panelBox() {
        const p = (this.applet.panel && this.applet.panel.actor) ? this.applet.panel.actor : this.applet.actor;
        const [x, y] = p.get_transformed_position();
        const [w, h] = p.get_transformed_size();
        return { x, y, w, h };
    }

    _computeZoneRect(ox, oy, big, lift) {
        const p = this._panelBox();
        let x1 = ox, y1 = oy, x2 = ox + big, y2 = oy + big;
        switch (this.applet.orientation) {
            case St.Side.TOP:   y1 = p.y + p.h; y2 = oy + big + lift; break;
            case St.Side.LEFT:  x1 = p.x + p.w; x2 = ox + big + lift; break;
            case St.Side.RIGHT: x1 = ox - lift; x2 = p.x; break;
            default:            y1 = oy - lift; y2 = p.y; break; // BOTTOM
        }
        if (x2 - x1 < 1 || y2 - y1 < 1) return null;
        return { x1: Math.round(x1), y1: Math.round(y1), x2: Math.round(x2), y2: Math.round(y2) };
    }

    _ensureZone() {
        if (this.zone || !this.zoneRect) return;
        const t0 = nowMs();
        const r = this.zoneRect;
        const zone = new St.Widget({ reactive: true });
        zone.set_position(r.x1, r.y1);
        zone.set_size(r.x2 - r.x1, r.y2 - r.y1);
        const item = this.item;
        if (item.zonePress)
            zone.connect("button-press-event", (actor, event) => {
                item.zonePress(event);
                return Clutter.EVENT_STOP;
            });
        zone.connect("button-release-event", (actor, event) => {
            if (event.get_button() === 1) this._clicked();
            if (item.zoneRelease) item.zoneRelease(event);
            else if (event.get_button() === 1) this.launch();
            return Clutter.EVENT_STOP;
        });
        Main.layoutManager.addChrome(zone, { affectsInputRegion: true });
        this._keepUnder(zone);
        this.zone = zone;
        this._debug("click zone added in " + (nowMs() - t0).toFixed(1) + " ms");
    }

    _removeZone() {
        if (this.zone) {
            const z = this.zone;
            this.zone = null;
            try { Main.layoutManager.removeChrome(z); } catch (e) {}
            z.destroy();
        }
    }

    // ---- debug timing --------------------------------------------------------

    _debug(msg) {
        if (this.applet.debugLog)
            global.log(LOG + "[" + this.appName + "] " + msg);
    }

    _debugStart() {
        if (!this.applet.debugLog) return;
        this._debugStop();
        this._frames = [];
        try {
            this._frameId = global.stage.connect("after-paint", () => this._frames.push(nowMs()));
        } catch (e) {}
    }

    _debugStop() {
        if (this._frameId) {
            global.stage.disconnect(this._frameId);
            this._frameId = 0;
        }
    }

    _debugEnd(phase) {
        if (!this.applet.debugLog || !this._frames) return;
        this._debugStop();
        const f = this._frames;
        let gaps = [];
        for (let i = 1; i < f.length; i++) gaps.push(f[i] - f[i - 1]);
        const max = gaps.length ? Math.max(...gaps) : 0;
        const slow = gaps.filter(g => g > 25).map(g => g.toFixed(0));
        this._debug(phase + ": " + f.length + " frames, longest gap " + max.toFixed(1) +
                    " ms, gaps over 25 ms: [" + slow.join(", ") + "]");
        this._frames = null;
    }

    // ---- animation ------------------------------------------------------------

    _isTurning() {
        return this.applet.zoomStyle === "spin" || this.applet.zoomStyle === "flip";
    }

    _isFlip() {
        return this.applet.zoomStyle === "flip";
    }

    _resetRotation() {
        this._stopSpin();
        this.spinner.remove_all_transitions();
        this.spinner.rotation_angle_x = 0;
        this.spinner.rotation_angle_y = 0;
        this.spinner.rotation_angle_z = 0;
    }

    _isVertical() {
        const o = this.applet.orientation;
        return o === St.Side.LEFT || o === St.Side.RIGHT;
    }

    zoomIn() {
        if (!this.overlay || this.applet.dragHold) return;
        if (this.state === "in") return;
        // The applet's own big popup is open (a menu): stay out of its way.
        try { if (this.item.blocked && this.item.blocked()) return; } catch (e) {}
        if (this.state === "idle") this._refreshIcon();
        // The panel's icon size changed under us: rebuild with the new sizes.
        if (this.state === "idle" && this.applet.iconSize + "/" + this.applet.zoomSize !== this._builtFor) {
            if (this.applet._queueRebuild) this.applet._queueRebuild();
            return;
        }
        const a = this.applet;
        // Only one icon zoomed at a time: the one just entered wins.
        for (let l of a.launchers)
            if (l !== this) l.zoomOut();
        const ov = this.overlay;
        const t0 = nowMs();

        if (this.state === "nudge") {
            // Already set up and risen a little: grow from here, no setup wait.
            this.state = "in";
            this._spunOver = false;
            this._debugStart();
            this._growTo(true);
            this._scheduleTip();
            return;
        }

        if (this.state === "out") {
            // Re-hovered during the shrink: head back up from where it is.
            this._stopWatch();
            this._clearTimer();
            this.state = "in";
            this._debugStart();
            this._growTo(true);
            this._scheduleTip();
            return;
        }

        if (!this._setupOverlay(this._isTurning())) {
            const { w, h } = this._picRect();
            this._debug("no zoom: icon " + Math.round(w) + "x" + Math.round(h) + ", zoom " + this._zoomSize());
            return;
        }
        this.state = "in";
        this._spunOver = false;
        this._scheduleTip();
        this._debug("setup took " + (nowMs() - t0).toFixed(1) + " ms; grow " + a.growMs +
                    " ms, shrink " + a.shrinkMs + " ms, drawings: " + this.blend);
        this._debugStart();

        // Start the grow only after that frame has been drawn, so any one-off setup
        // cost can't eat the beginning of the animation.
        this._afterNextPaint(() => {
            if (this.state !== "in") return;
            this._debug("first frame after " + (nowMs() - t0).toFixed(1) + " ms");
            this._growTo(false);
        });
    }

    // Place the copy exactly over the panel icon, showing the same drawing the panel
    // shows, at the scale that matches it. Returns false if there is nothing to zoom.
    _setupOverlay(allowSameSize) {
        const a = this.applet;
        const ov = this.overlay;
        const scaleFactor = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const big = this._zoomSize() * scaleFactor;
        this.lift = a.lift * scaleFactor;
        // Screen measurements can carry tiny floating-point errors (38.00001 px),
        // so work in whole pixels.
        const pr = this._picRect();
        const rw = pr.w, rh = pr.h;
        const w = Math.round(rw), h = Math.round(rh);
        if (w <= 0 || big < w || (big === w && !allowSameSize && this.lift === 0)) return false;

        const x = pr.x, y = pr.y;
        let px, py, ox, oy;
        switch (a.orientation) {
            case St.Side.TOP:   px = 0.5; py = 0;   ox = x + w / 2 - big / 2; oy = y; break;
            case St.Side.LEFT:  px = 0;   py = 0.5; ox = x; oy = y + h / 2 - big / 2; break;
            case St.Side.RIGHT: px = 1;   py = 0.5; ox = x + w - big; oy = y + h / 2 - big / 2; break;
            default:            px = 0.5; py = 1;   ox = x + w / 2 - big / 2; oy = y + h - big; break;
        }
        ox = Math.round(ox); oy = Math.round(oy);
        // Centered over an odd-sized icon with an even zoom size (or the other
        // way round), the copy would sit half a pixel off: rounding moved it a
        // pixel. Keep whole-pixel placement, and grow from the icon's exact
        // center instead, so the copy starts exactly over the icon.
        if (px === 0.5) px = (x + w / 2 - ox) / big;
        if (py === 0.5) py = (y + h / 2 - oy) / big;
        this._debug("icon at " + x.toFixed(2) + "," + y.toFixed(2) + " size " + rw.toFixed(2) + "x" + rh.toFixed(2) +
                    "; copy at " + ox + "," + oy);
        this.zoneRect = this._computeZoneRect(ox, oy, big, this.lift);
        this.hoverRect = this._computeHoverRect(ox, oy, big, this.lift);
        if (this.item.ownSize) this._fitDrawings(Math.round(w / scaleFactor), Math.round(big / scaleFactor));
        // Place the copy exactly over the panel icon, showing the same drawing the
        // panel shows. The panel icon stays visible underneath for this first frame.
        ov.remove_all_transitions();
        this.ovBig.remove_all_transitions();
        ov.set_size(big, big);
        ov.set_pivot_point(px, py);
        ov.set_position(ox, oy);
        this.startScale = w / big;
        ov.set_scale(this.startScale, this.startScale);
        ov.translation_x = 0;
        ov.translation_y = 0;
        this._stopClick();
        this.clicker.set_size(big, big);
        this.spinner.set_size(big, big);
        this._resetRotation();
        this._setupShadow(big);
        this._smooth(this.ovBig);
        if (this.ovSmall) {
            const s = big / w;
            this.ovSmall.set_scale(s, s);
            this.ovSmall.opacity = 255;
            this.ovBig.opacity = 0;
        } else {
            this.ovBig.opacity = 255;
        }
        Main.uiGroup.set_child_above_sibling(ov, null);
        this._addBadges(ov, big, px, py, ox, oy);
        this._anchor = this._followPos();
        this._zoomedAt = nowMs();
        this._previewClosed = false;
        this._startFollow();
        this._keepUnder(ov);
        ov.show();
        ov.opacity = 255;
        return true;
    }

    // The applet's badges (GWL: window count, notifications) ride on the zoomed
    // icon: a copy of each goes inside the zoom, the original is hidden meanwhile.
    _addBadges(ov, big, px, py, ox, oy) {
        this._removeBadges();
        let list = [];
        try { list = this.item.badges ? this.item.badges() : []; } catch (e) {}
        const s = this.startScale;
        const pivX = ox + px * big, pivY = oy + py * big;   // pivot, on screen
        for (let b of list) {
            try {
                if (!b || !b.visible || !b.mapped || b.opacity === 0) continue;   // hidden: nothing to copy
                const [bx, by] = b.get_transformed_position();
                let c = this._sharpBadge(b, 1 / s);
                if (!c) {
                    c = new Clutter.Clone({ source: b, reactive: false });
                    c.set_scale(1 / s, 1 / s);
                }
                c.set_pivot_point(0, 0);
                c.set_position(px * big + (bx - pivX) / s, py * big + (by - pivY) / s);
                ov.add_child(c);            // above the spinner: badges don't turn
                this._badges.push([b, c, b.opacity]);
                b.opacity = 0;              // the copy still draws it
            } catch (e) {}
        }
    }

    // A copy of a badge drawn at full zoom size (k times larger) from the same
    // theme style, so its number stays sharp when zoomed. Null if it can't.
    _sharpBadge(b, k) {
        try {
            const label = b.get_first_child();
            if (!label || !(label instanceof St.Label)) return null;
            const font = label.get_theme_node().get_font();
            const size = font.get_size() / Pango.SCALE;
            if (!(size > 0)) return null;
            const unit = font.get_size_is_absolute() ? "px" : "pt";
            const bn = b.get_theme_node();
            const r = bn.get_border_radius(St.Corner.TOPLEFT);
            const w = Math.round(b.width * k), h = Math.round(b.height * k);
            const box = new St.Widget({
                style_class: b.get_style_class_name(), important: true, reactive: false,
                layout_manager: new Clutter.BinLayout(), width: w, height: h,
                style: "padding: 0; border-radius: " + Math.round(r * k) + "px;"
            });
            const copy = new St.Label({
                style_class: label.get_style_class_name(), important: true, text: label.text,
                x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
                x_expand: true, y_expand: true,
                style: "padding: 0; margin: 0; font-size: " + (size * k).toFixed(2) + unit + ";"
            });
            box.add_child(copy);
            return box;
        } catch (e) {
            return null;
        }
    }

    _removeBadges() {
        for (let [b, c, op] of (this._badges || [])) {
            try { c.destroy(); } catch (e) {}
            try { b.opacity = op; } catch (e) {}           // exactly as it was
        }
        this._badges = [];
    }

    // The panel icon can move while our copy shows (a window opened or closed and
    // the panel's applets shifted): move the copy, its hover and click areas
    // and its tooltip along with it. Measured on the icon's button, which the
    // applets' own click animations don't move.
    _startFollow() {
        if (this._followId) return;
        this._followId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FOLLOW_MS, () => {
            if (!this.overlay || this.state === "idle" || this.state === "gone") {
                this._followId = 0;
                return GLib.SOURCE_REMOVE;
            }
            try { this._follow(); } catch (e) {}
            try { this._syncPreview(); } catch (e) {}
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopFollow() {
        if (this._followId) {
            GLib.source_remove(this._followId);
            this._followId = 0;
        }
    }

    _follow() {
        if (!this.actor || !this.actor.mapped || !this._anchor) return;
        const [x, y] = this._followPos();
        const dx = Math.round(x - this._anchor[0]), dy = Math.round(y - this._anchor[1]);
        if (!dx && !dy) return;
        this._anchor = [this._anchor[0] + dx, this._anchor[1] + dy];
        const ov = this.overlay;
        ov.set_position(ov.x + dx, ov.y + dy);
        const shift = r => r ? { x1: r.x1 + dx, y1: r.y1 + dy, x2: r.x2 + dx, y2: r.y2 + dy } : r;
        this.hoverRect = shift(this.hoverRect);
        this.zoneRect = shift(this.zoneRect);
        if (this.zone) this.zone.set_position(this.zone.x + dx, this.zone.y + dy);
        if (this._tipShowing()) this._placeTip();
        if (this.state === "fisheye") {
            this.center += this._isVertical() ? dy : dx;
            if (this.applet._fisheyeMoved) this.applet._fisheyeMoved();
        }
    }

    _afterNextPaint(cb) {
        this._cancelAfterPaint();
        try {
            this._paintId = global.stage.connect("after-paint", () => {
                this._cancelAfterPaint();
                GLib.idle_add(GLib.PRIORITY_HIGH, () => { cb(); return GLib.SOURCE_REMOVE; });
            });
            global.stage.queue_redraw();
        } catch (e) {
            cb();
        }
    }

    _cancelAfterPaint() {
        if (this._paintId) {
            global.stage.disconnect(this._paintId);
            this._paintId = 0;
        }
    }

    _growTo(resumed) {
        const a = this.applet;
        const ov = this.overlay;
        const style = STYLES[a.zoomStyle] || STYLES.smooth;
        const d = a.growMs;
        this.icon.opacity = 0;   // the copy is showing the same picture now

        // Switch drawings.
        if (this.ovSmall) {
            if (this._isFlip()) {
                // Switched by the angle handler when edge-on. On a resumed grow the
                // icon doesn't turn far enough, so blend quickly instead.
                if (resumed) {
                    ease(this.ovBig, Clutter.AnimationMode.LINEAR, 80, { opacity: 255 });
                    this._setTimer(80, () => { if (this.state === "in") this.ovSmall.opacity = 0; });
                }
            } else {
                const f = resumed ? Math.min(style.fadeMs, 80) : Math.min(style.fadeMs, d * 0.8);
                if (f <= 0) {
                    this.ovBig.opacity = 255;
                    this.ovSmall.opacity = 0;
                } else {
                    ease(this.ovBig, Clutter.AnimationMode.LINEAR, f, { opacity: 255 });
                    this._setTimer(f, () => { if (this.state === "in") this.ovSmall.opacity = 0; });
                }
            }
        } else {
            this.ovBig.opacity = 255;
        }

        let t = { scale_x: 1, scale_y: 1, translation_x: 0, translation_y: 0 };
        switch (a.orientation) {
            case St.Side.TOP:   t.translation_y = this.lift; break;
            case St.Side.LEFT:  t.translation_x = this.lift; break;
            case St.Side.RIGHT: t.translation_x = -this.lift; break;
            default:            t.translation_y = -this.lift; break;
        }
        ease(ov, style.mode, d, t);

        if (this.applet.zoomStyle === "spin") {
            this._spinUp();                                           // flat, like a wheel
        } else if (this._isFlip() && !resumed) {
            const sp = this.spinner;
            if (this._isVertical())
                ease(sp, style.mode, d, { rotation_angle_x: 360 });   // top over bottom
            else
                ease(sp, style.mode, d, { rotation_angle_y: 360 });   // like a coin
        }
    }

    zoomOut() {
        this._zoomLeft();   // e.g. a neighbor took over: let the applet close its thumbnails
        this._stopPoll();
        this._cancelAfterPaint();
        this._hideTip();
        if (this.state !== "in") return;
        this.state = "out";
        this._closePreview();
        this._removeZone();
        this._debugEnd("grow (interrupted)");
        this._debugStart();

        const d = this.applet.shrinkMs;
        this._outScaleDone = false;
        if (this._spinId) this._spinDown();
        if (d <= 0) {
            if (!this._spinId) this._finishOut();
            return;
        }
        this._clearTimer();
        const ov = this.overlay;
        // Start the shrink on fresh transitions instead of re-aiming the grow's.
        // Re-aiming sometimes left an animation that never moved (logs: "shrink
        // ended while still zoomed (scale 1.000 ...)"). Removing them emits no
        // completed signal.
        if (this.applet.debugLog) this._debug("shrink start: " + this._describeScaleTransition());
        for (let p of ["scale-x", "scale-y", "translation-x", "translation-y"])
            ov.remove_transition(p);
        this._shrinkStart = nowMs();
        ease(ov, SHRINK_MODE, d, {
            scale_x: this.startScale, scale_y: this.startScale, translation_x: 0, translation_y: 0
        });
        this._startWatch();
        // Flip left mid-turn: finish the turn the short way round.
        const sp = this.spinner;
        let r = {};
        for (let k of ["rotation_angle_x", "rotation_angle_y"])
            if (sp[k] > 0) r[k] = sp[k] >= 180 ? 360 : 0;
        if (Object.keys(r).length) ease(sp, SHRINK_MODE, d, r);

        if (this.ovSmall) {
            // Near the end: blend zoom-size drawing -> panel-size drawing.
            const f = Math.min(SHRINK_FADE_MS, d * 0.8);
            this._setTimer(d - f, () => {
                if (this.state !== "out") return;
                this.ovSmall.opacity = 255;
                ease(this.ovBig, Clutter.AnimationMode.LINEAR, f, { opacity: 0 });
            });
        }
    }

    // ---- click animations -------------------------------------------------------

    _clicked() {
        if (!this.overlay) return;
        this._previewClosed = true;
        const a = this.applet;
        // Spin: a click gives the wheel a push (it eases back to its set speed).
        if (a.zoomStyle === "spin" && a.spinPush && this._spinId &&
            this._spinMode === "up" && !this._spinDirPending) {
            const now = nowMs();
            const kick = 1 + ((this._flick || 1) - 1) *
                         Math.exp(-(now - (this._flickStart || now)) / FLICK_FADE_MS);
            this._setFlick(now, kick + PUSH_KICK);
        }
        const style = a.clickStyle;
        if (!(style in CLICK_MS)) return;
        // No zoom showing (e.g. zoom 100 % and no lift): put our copy over the
        // panel icon just for the click.
        if (this.state === "idle" || this.state === "click") {
            if (!this._setupOverlay(true)) return;
            this.state = "click";
            this.icon.opacity = 0;      // the copy shows the same picture
        } else if (this.state !== "in" && this.state !== "fisheye") {
            return;
        }
        this._playClick(style);
    }

    _playClick(style) {
        this._stopClick();
        const c = this.clicker;
        const big = this.overlay.width;
        const vertical = this._isVertical();
        const [epx, epy] = this.overlay.get_pivot_point();   // the panel edge
        // Away from the panel.
        let ax = 0, ay = 0;
        switch (this.applet.orientation) {
            case St.Side.TOP:   ay = 1; break;
            case St.Side.LEFT:  ax = 1; break;
            case St.Side.RIGHT: ax = -1; break;
            default:            ay = -1; break;
        }
        if (style === "hop" || style === "jello") c.set_pivot_point(epx, epy);
        else c.set_pivot_point(0.5, 0.5);
        if (style === "ripple") {
            const r = new Clutter.Clone({ source: this.spinner, reactive: false });
            r.set_size(big, big);
            r.set_pivot_point(0.5, 0.5);
            r.opacity = 0;
            this.overlay.insert_child_below(r, c);
            this._ripple = r;
        }
        const dur = CLICK_MS[style] * (SPEED[this.applet.speed] || 1.0);
        const start = nowMs();
        const frame = () => {
            const p = Math.min(1, (nowMs() - start) / dur);
            let sx = 1, sy = 1, d = 0;
            if (style === "press") {
                const q = p < 0.3 ? easeOutQuad(p / 0.3) : 1 - easeOutCubic((p - 0.3) / 0.7);
                sx = sy = 1 - PRESS_DEPTH * q;
            } else if (style === "pulse") {
                sx = sy = 1 + PULSE_SWELL * Math.sin(Math.PI * easeOutQuad(p));
            } else if (style === "hop") {
                const q = p < 0.32 ? easeOutQuad(p / 0.32) : 1 - easeOutBounce((p - 0.32) / 0.68);
                d = HOP_HEIGHT * big * q;
            } else if (style === "jello") {
                const w = JELLO_AMOUNT * Math.exp(-4.5 * p) * Math.sin(2 * Math.PI * 2.5 * p) * (1 - p);
                // Squashed against the panel, then stretched away from it.
                if (vertical) { sx = 1 - w; sy = 1 + w; } else { sx = 1 + w; sy = 1 - w; }
            } else if (style === "ripple") {
                sx = sy = 1 - 0.06 * Math.sin(Math.PI * p);
                if (this._ripple) {
                    const g = 1 + RIPPLE_GROW * easeOutQuad(p);
                    this._ripple.set_scale(g, g);
                    this._ripple.opacity = Math.round(170 * Math.pow(1 - p, 1.5));
                }
            }
            c.set_scale(sx, sy);
            c.translation_x = ax * d;
            c.translation_y = ay * d;
            if (p >= 1) {
                this._clickId = 0;
                this._stopClick();
                if (this.state === "click") this._finishOut();   // back to the panel icon
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        };
        frame();
        this._clickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CLICK_TICK_MS, frame);
    }

    _stopClick() {
        if (this._clickId) {
            GLib.source_remove(this._clickId);
            this._clickId = 0;
        }
        if (this._ripple) {
            this._ripple.destroy();
            this._ripple = null;
        }
        if (this.clicker) {
            this.clicker.set_scale(1, 1);
            this.clicker.translation_x = 0;
            this.clicker.translation_y = 0;
        }
    }

    // The copy is now exactly over the panel icon: swap them in one frame.
    _finishOut() {
        this._stopFollow();
        this._stopClick();
        this._stopWatch();
        this._clearTimer();
        this._debugEnd("shrink");
        this.state = "idle";
        this._removeZone();
        this._removeBadges();
        if (this.icon) {
            // Only the opacity: Cinnamon's own click animation may be scaling
            // this icon, and stopping it would leave the icon part-shrunk.
            this.icon.remove_transition("opacity");
            this.icon.opacity = 255;
        }
        if (this.overlay) {
            this.overlay.remove_all_transitions();
            this.ovBig.remove_all_transitions();
            this.overlay.opacity = 0;
            // Hidden, not just see-through: Cinnamon finds where a dragged icon is
            // dropped by asking what is under the pointer, invisible actors included.
            this.overlay.hide();
            this._resetRotation();
        }
    }

    // A drag has started (Cinnamon's own reordering): put the panel icon back at once.
    dragStop() {
        if (!this.overlay) return;
        this._stopPoll();
        this._stopSpin();
        this._cancelAfterPaint();
        this._hideTip();
        this._finishOut();
    }

    // ---- continuous spin ------------------------------------------------------

    _spinUp() {
        const rpm = SPIN_RPM[this.applet.speed] || SPIN_RPM.normal;
        this._spinMax = rpm * 6;              // degrees per second
        this._spinMode = "up";
        this._spinDirPending = true;          // decided from the pointer's path
        if (!this._spinId) {
            this._spinAngle = this.spinner.rotation_angle_z % 360;
            this._spinVel = this._spinVel || 0;
            this._spinLast = nowMs();
            this._spinId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SPIN_TICK_MS, () => this._spinTick());
        }
    }

    // Which way round did the pointer come in? Seen from the icon's center, a path
    // passing clockwise turns it clockwise (sweeping right over the top of an icon
    // on a bottom panel), and the other way counter-clockwise. Straight at the
    // center, or no movement: keep the last direction (clockwise at first).
    _readSpinDir(now) {
        const last = this._spinDir || 1;
        const p0 = this._enterPoint;
        if (!p0) { this._spinDir = last; this._spinDirPending = false; return; }
        const [px, py] = global.get_pointer();
        const vx = px - p0[0], vy = py - p0[1];
        const vlen = Math.hypot(vx, vy);
        if (vlen < SPIN_DIR_MIN_PX) {
            if (now - (this._enterTime || 0) > SPIN_DIR_WAIT_MS) {
                this._spinDir = last;
                this._spinDirPending = false;
                this._setFlick(now, FLICK_MIN);
                this._debug("spin: no movement -> " + (last > 0 ? "clockwise" : "counter-clockwise"));
            }
            return;
        }
        const br = this._picRect();
        const bx = br.x, by = br.y, bw = br.w, bh = br.h;
        const rx = (p0[0] + px) / 2 - (bx + bw / 2);
        const ry = (p0[1] + py) / 2 - (by + bh / 2);
        const rlen = Math.hypot(rx, ry);
        const cross = rx * vy - ry * vx;      // > 0: clockwise on screen (y points down)
        let dir = last;
        if (rlen > 0.15 * Math.max(bw, bh) && Math.abs(cross) > 0.2 * rlen * vlen)
            dir = cross > 0 ? 1 : -1;
        this._spinDir = dir;
        this._spinDirPending = false;
        const speed = vlen / Math.max(0.008, (now - (this._enterTime || now)) / 1000);   // px/s
        this._setFlick(now, speed / this._spinFeel().flickRef);
        this._debug("spin: " + (dir > 0 ? "clockwise" : "counter-clockwise") +
                    ", pointer " + Math.round(speed) + " px/s -> kick x" + this._flick.toFixed(2) +
                    " (entered " + Math.round(rx) + "," + Math.round(ry) + " from center, moving " +
                    Math.round(vx) + "," + Math.round(vy) + ")");
    }

    _spinFeel() {
        return SPIN_FEEL[this.applet.speed] || SPIN_FEEL.normal;
    }

    _setFlick(now, k) {
        const rpm = SPIN_RPM[this.applet.speed] || SPIN_RPM.normal;
        const cap = Math.max(1, FLICK_MAX_RPM / rpm);
        this._flick = Math.max(FLICK_MIN, Math.min(FLICK_MAX, cap, k));
        this._flickStart = now;
    }

    // Let go: friction slows it, the weight brings it to rest upright.
    _spinDown() {
        this._spinMode = "down";
        this._spinDownStart = nowMs();
    }

    _spinTick() {
        const now = nowMs();
        const dt = Math.min(0.1, Math.max(0.001, (now - this._spinLast) / 1000));
        this._spinLast = now;
        let done = false;

        if (this._spinMode === "up") {
            if (this._spinDirPending) this._readSpinDir(now);
            // Until the direction is known, just keep whatever turn it has.
            if (!this._spinDirPending) {
                // The flick's kick fades back to the set speed.
                const kick = 1 + ((this._flick || 1) - 1) *
                             Math.exp(-(now - (this._flickStart || now)) / FLICK_FADE_MS);
                const target = this._spinMax * this._spinDir * kick;
                this._spinVel += (target - this._spinVel) * (1 - Math.exp(-dt * 1000 / this._spinFeel().upMs));
            }
            this._spinAngle = (this._spinAngle + this._spinVel * dt) % 360;
        } else {
            // Work in radians; small steps keep the motion smooth and stable.
            const feel = this._spinFeel();
            let phi = this._spinAngle * Math.PI / 180;
            let w = this._spinVel * Math.PI / 180;
            for (let t = 0; t < dt; t += SPIN_STEP_S) {
                const h = Math.min(SPIN_STEP_S, dt - t);
                const a = -feel.weight * Math.sin(phi)
                          - feel.damp * w / (1 + Math.abs(w) / SPIN_DAMP_FADE)
                          - feel.friction * Math.tanh(w);
                w += a * h;
                phi += w * h;
            }
            this._spinVel = w * 180 / Math.PI;
            this._spinAngle = ((phi * 180 / Math.PI) % 360 + 360) % 360;
            const off = this._spinAngle > 180 ? this._spinAngle - 360 : this._spinAngle;
            if ((Math.abs(off) < 0.5 && Math.abs(this._spinVel) < 3) ||
                now - this._spinDownStart > SPIN_MAX_DOWN_S * 1000)
                done = true;
        }

        this.spinner.rotation_angle_z = this._spinAngle;
        if (!done) return GLib.SOURCE_CONTINUE;

        // At rest, upright.
        this._spinId = 0;
        this._spinVel = 0;
        this._spinAngle = 0;
        this.spinner.rotation_angle_z = 0;
        if (this.state === "out" && (this._outScaleDone || !this._overlayAnimating())) {
            if (this._atRest()) this._finishOut();
            else this._rescueShrink("spin ended while still zoomed");
        }
        return GLib.SOURCE_REMOVE;
    }

    // Is the copy back at panel size and position?
    _atRest() {
        const ov = this.overlay;
        const tol = 0.004;
        return Math.abs(ov.scale_x - this.startScale) < tol &&
               Math.abs(ov.scale_y - this.startScale) < tol &&
               Math.abs(ov.translation_x) < 0.5 && Math.abs(ov.translation_y) < 0.5;
    }

    // Shrink quickly from wherever the copy is now, on fresh transitions.
    _rescueShrink(why) {
        const after = this._shrinkStart ? (nowMs() - this._shrinkStart).toFixed(0) + " ms after shrink start" : "";
        this._debug("watchdog: " + why + " (scale " + this.overlay.scale_x.toFixed(3) +
                    ", rest " + this.startScale.toFixed(3) + ", " + after + ", " +
                    this._describeScaleTransition() + ") -> quick shrink");
        const ov = this.overlay;
        ov.remove_all_transitions();   // drops them without a completed signal
        ease(ov, SHRINK_MODE, RESCUE_MS, {
            scale_x: this.startScale, scale_y: this.startScale, translation_x: 0, translation_y: 0
        });
        this._startWatch();
    }

    // For the debug log: the state of the scale animation right now.
    _describeScaleTransition() {
        const t = this.overlay.get_transition("scale-x");
        if (!t) return "no scale animation";
        return "scale animation " + (t.is_playing() ? "playing" : "NOT playing") + " " +
               t.get_elapsed_time() + "/" + t.get_duration() + " ms";
    }

    // While shrinking, make sure the copy keeps moving toward rest. The first
    // check comes early: a shrink that hasn't moved at all by then is stuck.
    _startWatch() {
        this._stopWatch();
        const first = this.overlay.scale_x;
        this._watchFirstId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, WATCH_FIRST_MS, () => {
            this._watchFirstId = 0;
            if (this.state === "out" && this.overlay && !this._atRest() &&
                Math.abs(this.overlay.scale_x - first) < 1e-6 &&
                Math.abs(first - this.startScale) > 0.004) {
                this._rescueShrink("shrink not moving");
            }
            return GLib.SOURCE_REMOVE;
        });
        let last = this.overlay.scale_x, still = 0;
        this._watchId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, WATCH_MS, () => {
            if (this.state !== "out" || !this.overlay) { this._watchId = 0; return GLib.SOURCE_REMOVE; }
            if (this._atRest()) {
                this._watchId = 0;
                if (!this._overlayAnimating()) {
                    // Arrived, but the completed signal never came.
                    if (this._spinId) this._outScaleDone = true;
                    else this._finishOut();
                }
                return GLib.SOURCE_REMOVE;
            }
            const s = this.overlay.scale_x;
            still = Math.abs(s - last) < 1e-4 ? still + 1 : 0;
            last = s;
            if (still < WATCH_STILL) return GLib.SOURCE_CONTINUE;
            this._watchId = 0;
            this._rescueShrink(this._overlayAnimating() ? "shrink stalled" : "shrink missing");
            return GLib.SOURCE_REMOVE;
        });
    }

    _stopWatch() {
        if (this._watchFirstId) {
            GLib.source_remove(this._watchFirstId);
            this._watchFirstId = 0;
        }
        if (this._watchId) {
            GLib.source_remove(this._watchId);
            this._watchId = 0;
        }
    }

    _overlayAnimating() {
        const ov = this.overlay;
        return ["scale-x", "scale-y", "translation-x", "translation-y"].some(p => ov.get_transition(p) !== null);
    }

    _stopSpin() {
        if (this._spinId) {
            GLib.source_remove(this._spinId);
            this._spinId = 0;
        }
        this._spinVel = 0;
        this._spinAngle = 0;
    }

    // ---- fisheye (driven by the applet) ----------------------------------------

    fisheyeBegin() {
        if (!this.overlay || this.applet.dragHold) return false;
        try { if (this.item.blocked && this.item.blocked()) return false; } catch (e) {}
        if (this.state === "in" || this.state === "out") {
            this._stopPoll();
            this._cancelAfterPaint();
            this._finishOut();
        }
        this._refreshIcon();       // the picture may have changed since we attached
        if (!this._setupOverlay(true)) return false;
        this.state = "fisheye";
        this.fe = 0;               // current share of the zoom, 0..1
        this.feBig = !this.ovSmall; // showing the large drawing?
        this.icon.opacity = 0;     // the copy shows the same picture
        const { x, y, w, h } = this._picRect();
        this.center = this.applet._isVertical() ? y + h / 2 : x + w / 2;
        return true;
    }

    fisheyeSet(f) {
        if (this.state !== "fisheye") return;
        this.fe = f;
        const ov = this.overlay;
        const s = this.startScale + (1 - this.startScale) * f;
        ov.set_scale(s, s);
        const l = this.lift * f;
        switch (this.applet.orientation) {
            case St.Side.TOP:   ov.translation_y = l; break;
            case St.Side.LEFT:  ov.translation_x = l; break;
            case St.Side.RIGHT: ov.translation_x = -l; break;
            default:            ov.translation_y = -l; break;
        }
        // Switch drawings with a short cross-fade once the icon has grown a
        // little: it is growing faster by then, which hides the switch, and
        // icons further away keep their crisp small drawing.
        if (this.ovSmall) {
            // The top drawing fades over a solid one (fading both at once let
            // the panel show through: a flash). The small one is removed once
            // the large one is in, or it would show, stretched and blurry,
            // around the large one's edges.
            const ms = STYLES.fisheye.fadeMs;
            if (!this.feBig && f > FISHEYE_ART_UP) {
                this.feBig = true;
                ease(this.ovBig, Clutter.AnimationMode.LINEAR, ms, { opacity: 255 });
                this._feArtLater(ms, () => { if (this.feBig) this.ovSmall.opacity = 0; });
            } else if (this.feBig && f < FISHEYE_ART_DOWN) {
                this.feBig = false;
                this._feArtLater(0, null);
                this.ovSmall.opacity = 255;     // solid, underneath
                ease(this.ovBig, Clutter.AnimationMode.LINEAR, ms, { opacity: 0 });
            }
        }
    }

    // Run cb after ms (one at a time; cb null just cancels).
    _feArtLater(ms, cb) {
        if (this._feArtId) GLib.source_remove(this._feArtId);
        this._feArtId = 0;
        if (!cb) return;
        this._feArtId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(1, ms), () => {
            this._feArtId = 0;
            if (this.overlay && this.ovSmall && this.state === "fisheye") cb();
            return GLib.SOURCE_REMOVE;
        });
    }

    // ---- neighbor lift (driven by the applet) ---------------------------------

    nudgeBegin() {
        if (!this.overlay || this.applet.dragHold) return false;
        if (this.state !== "idle") return false;
        this._refreshIcon();
        if (!this._setupOverlay(true)) return false;
        this.state = "nudge";
        this.nf = 0;
        this.icon.opacity = 0;     // the copy shows the same picture
        return true;
    }

    // f: share of the zoom, small (keeps the panel-size drawing).
    nudgeSet(f) {
        if (this.state !== "nudge") return;
        this.nf = f;
        const ov = this.overlay;
        const s = this.startScale + (1 - this.startScale) * f;
        ov.set_scale(s, s);
        const l = this.lift * f;
        switch (this.applet.orientation) {
            case St.Side.TOP:   ov.translation_y = l; break;
            case St.Side.LEFT:  ov.translation_x = l; break;
            case St.Side.RIGHT: ov.translation_x = -l; break;
            default:            ov.translation_y = -l; break;
        }
    }

    nudgeEnd() {
        if (this.state !== "nudge") return;
        this.state = "out";
        this._finishOut();
    }

    // Center along the panel, for the neighbor lift.
    panelCenter() {
        const [x, y] = this.actor.get_transformed_position();
        const [w, h] = this.actor.get_transformed_size();
        return this.applet._isVertical() ? y + h / 2 : x + w / 2;
    }

    fisheyeEnd() {
        if (this.state !== "fisheye") return;
        this._feArtLater(0, null);
        this._hideTip();
        this.state = "out";
        this._closePreview();
        this._finishOut();
    }

    destroy() {
        if (!this.overlay) return;      // already let go
        this.state = "gone";
        try { if (this._actorDestroyId) this.actor.disconnect(this._actorDestroyId); } catch (e) {}
        this._actorDestroyId = 0;
        this._stopWatch();
        this._stopSpin();
        this._clearTimer();
        this._stopPoll();
        this._cancelAfterPaint();
        this._debugStop();
        this._removeZone();
        this._removeBadges();
        this._stopFollow();
        this._stopClick();
        this._feArtLater(0, null);
        this._dropShadow();
        this.clicker = null;
        this._hideTip();
        if (this.tip) this.tip.destroy();
        this.tip = null;
        this.overlay.destroy();
        this.overlay = null;
        this.spinner = null;
        this.ovBig = null;
        this.ovSmall = null;
        // Leave Cinnamon's launcher as it was (it may already be destroyed).
        this._unwatchMenu();
        this._unwatchPreviews();
        try { if (this._dragBeginId) this._dragSource.disconnect(this._dragBeginId); } catch (e) {}
        this._dragBeginId = 0;
        this._dragSource = null;
        try { if (this._capturedId) this.actor.disconnect(this._capturedId); } catch (e) {}
        this._capturedId = 0;
        try { if (this._hoverId) this.actor.disconnect(this._hoverId); } catch (e) {}
        try { if (this.actor.hover) this.actor.add_style_pseudo_class("hover"); } catch (e) {}
        this._hoverId = 0;
        try { if (this.item.detach) this.item.detach(); } catch (e) {}
        try { this.icon.opacity = 255; } catch (e) {}
        this.actor = null;
        this.item = null;
        this.icon = null;
        this.iconBox = null;
    }
}

// Settings each applet has its own copy of, on its own page: "pl-speed",
// "gwl-speed"... (the host's prefix + the key).
const APPLET_KEYS = ["enabled", "zoom-style", "speed", "fisheye-reach", "zoom-percent",
                     "lift", "neighbor-lift", "spacing", "hide-theme-hover"];
// Read at click time: no rebuild needed.
//   click-style

// Settings shared by all hosts (bound on the extension object).
const SHARED_KEYS = [
    ["debug-log", "debugLog"],
    ["lift-shadow", "liftShadow"],
    // Hidden overrides (edit the settings file to use them).
    ["artwork-mode", "artworkMode"],
    ["grow-ms", "growMsOverride"],
    ["shrink-ms", "shrinkMsOverride"]
];

// One host per running Cinnamon applet: plays the part our own applet plays in
// The animations for one applet. Subclasses say which icons there are and when they change.
class ZoomHost {
    constructor(ext, stockApplet) {
        this.ext = ext;
        this.settings = ext.settings;
        this.stockApplet = stockApplet;
        this.launchers = [];
        this._byKey = new Map();     // applet's icon object -> ZoomLauncher
        this._fe = null;
        this._nudge = null;
        this._syncId = 0;
        this._watched = new Map();   // actor -> [signal ids]
        this._joined = [];           // [{ applet, make }]: one-icon applets next to this one
    }

    // One-icon applets that sit next to this applet and take its animations.
    setJoined(list) {
        const has = j => this._joined.some(o => o.applet === j.applet);
        const same = list.length === this._joined.length && list.every(has);
        this._joined = list.slice();
        // Also sync when a joined applet has finished building its icon since.
        const ready = this._joinedSources().length;
        if (same && ready === this._joinedReady) return;
        this._joinedReady = ready;
        this._queueSync();
    }

    _joinedSources() {
        return this._joined
            .filter(j => j.applet && j.applet.actor && (j.applet._applet_icon_box || j.applet._applet_icon))
            .map(j => [j.applet, () => j.make(j.applet, this)]);
    }

    // Follow an actor's children coming and going.
    _watch(actor) {
        if (!actor || this._watched.has(actor)) return;
        this._watched.set(actor, ["actor-added", "actor-removed"].map(
            sig => actor.connect(sig, () => this._queueSync())));
    }

    _unwatchAll(keep) {
        for (let [actor, ids] of this._watched) {
            if (keep && keep.has(actor)) continue;
            for (let id of ids) { try { actor.disconnect(id); } catch (e) {} }
            this._watched.delete(actor);
        }
    }

    get panel() { return this.stockApplet.panel; }
    get actor() { return this.stockApplet.actor; }
    get orientation() {
        const a = this.stockApplet;
        return a.orientation !== undefined ? a.orientation : a._orientation;
    }
    get iconSize() { return this.stockApplet.icon_size || 24; }

    // Our tooltip always stands in for Cinnamon's (theirs would sit under the zoom).
    get showTooltips() { return true; }
    get dragHold() { return this.ext.dragHold; }
    get hideThemeHover() { return !!this._get("hide-theme-hover"); }
    get liftShadow() { return !!this.ext.liftShadow; }
    // This applet's own settings page.
    get prefix() { return ""; }
    _get(key) { return this.settings.getValue(this.prefix + key); }
    get zoomPercent() { return this._get("zoom-percent"); }
    get lift() { return this._get("lift"); }
    get speed() { return this._get("speed"); }
    get fisheyeReach() { return this._get("fisheye-reach"); }
    get neighborLift() { return this._get("neighbor-lift"); }
    get spacingExtra() { return Math.max(0, this._get("spacing") || 0); }
    get clickStyle() { return String(this._get("click-style") || "press"); }
    get spinPush() { return true; }   // always: a click pushes the spinning icon
    get debugLog() { return this.ext.debugLog; }
    get artworkMode() { return this.ext.artworkMode; }
    get growMsOverride() { return this.ext.growMsOverride; }
    get shrinkMsOverride() { return this.ext.shrinkMsOverride; }

    get zoomStyle() {
        // split: v1.18 test values ended in ":2"
        const v = String(this._get("zoom-style")).split(":")[0];
        return (v in STYLES) ? v : "spin";
    }

    // Spacing between icons: set on the applet itself (subclasses). Icon sizes
    // are always the panel's own (Panel settings).
    _applySizes() {}
    _restoreSizes() {}

    get zoomSize() {
        const pct = Math.max(100, this.zoomPercent || 100);
        return Math.max(this.iconSize, Math.round(this.iconSize * pct / 100));
    }

    // Grow time: about 140 ms for 24->32 px and 200 ms for 24->48 px at normal
    // speed, longer for the bouncy, elastic and spin styles.
    _baseMs() {
        const grow = this.zoomSize - this.iconSize;
        const base = Math.min(400, Math.max(100, 110 + 3.75 * grow));
        return base * (SPEED[this.speed] || 1.0);
    }

    get growMs() {
        if (this.growMsOverride > 0) return this.growMsOverride;
        const style = STYLES[this.zoomStyle] || STYLES.smooth;
        let ms = this._baseMs() * style.timeFactor;
        if (style.minMs) ms = Math.max(ms, style.minMs * (SPEED[this.speed] || 1.0));
        return Math.round(ms);
    }

    get shrinkMs() {
        if (this.shrinkMsOverride > 0) return this.shrinkMsOverride;
        return Math.round(this._baseMs());
    }

    _isVertical() {
        return this.orientation === St.Side.LEFT || this.orientation === St.Side.RIGHT;
    }

    // ---- fisheye ----------------------------------------------------------------
    // While the pointer is over the launchers (or their zoomed icons), every icon's
    // size follows its distance from the pointer along the panel: full zoom under
    // the pointer, falling off smoothly over "reach" icons on each side.

    fisheyeStart() {
        if (this._fe || this.dragHold) return;
        const active = this.launchers.filter(l => l.fisheyeBegin());
        if (!active.length) return;

        // Area that keeps the effect going: all zoomed icons plus the launchers.
        let r = null, z = null;
        for (let l of active) {
            r = unionRect(r, l.hoverRect);
            z = unionRect(z, l.zoneRect);
        }
        const centers = active.map(l => l.center).sort((p, q) => p - q);
        let pitch = 0;
        for (let i = 1; i < centers.length; i++) pitch += centers[i] - centers[i - 1];
        pitch = centers.length > 1 ? pitch / (centers.length - 1) : (r.x2 - r.x1);

        this._fe = { launchers: active, area: r, zoneRect: z, zone: null, pitch,
                     misses: 0, focus: null, last: nowMs(), timerId: 0 };
        this._fe.timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FISHEYE_TICK_MS, () => this._fisheyeTick());
        this._fisheyeTick();
    }

    _fisheyeTick() {
        const fe = this._fe;
        if (!fe) return GLib.SOURCE_REMOVE;
        const now = nowMs();
        const dt = Math.max(1, now - fe.last);
        fe.last = now;

        const [px, py] = global.get_pointer();
        const isIn = r => !!r && px >= r.x1 && px < r.x2 && py >= r.y1 && py < r.y2;
        const inArea = isIn(fe.area);
        // An icon's thumbnails are open: they and the gap to them keep it going.
        let owner = null, mrect = null;
        for (let l of fe.launchers) {
            const r = l._menuRect();
            if (r) { owner = l; mrect = r; break; }
        }
        const inMenu = isIn(mrect);
        const inBridge = owner ? isIn(unionRect(owner.hoverRect, mrect)) : false;
        const inside = inArea || inBridge;
        fe.misses = inside ? 0 : fe.misses + 1;
        const engaged = fe.misses < FISHEYE_EXIT_MISSES;

        // Click catcher above the panel, once the pointer goes up there.
        const z = fe.zoneRect;
        if (engaged && !fe.zone && z && px >= z.x1 && px < z.x2 && py >= z.y1 && py < z.y2)
            this._fisheyeAddZone();

        let pos = this._isVertical() ? py : px;
        if (inMenu || (inBridge && !inArea)) pos = owner.center;   // hold the owner up
        const reach = (Math.max(1, this.fisheyeReach || 2) + 0.5) * fe.pitch;
        const tau = FISHEYE_FOLLOW_MS * (SPEED[this.speed] || 1.0);
        const k = 1 - Math.exp(-dt / tau);

        let focus = null, settled = true;
        for (let l of fe.launchers) {
            let target = 0;
            if (engaged) {
                const d = Math.min(1, Math.abs(pos - l.center) / reach);
                target = 0.5 * (1 + Math.cos(Math.PI * d));
            }
            let f = l.fe + (target - l.fe) * k;
            if (Math.abs(target - f) < 0.002) f = target;
            if (f !== target || f > 0) settled = false;
            l.fisheyeSet(f);
            if (engaged && (!focus || target > focus.target)) focus = { l, target };
        }

        this._fisheyeFocus(focus && focus.target > 0.5 ? focus.l : null);

        this._fisheyeMenuSync(engaged, false);

        if (!engaged && settled) {
            this.fisheyeStop();
            return GLib.SOURCE_REMOVE;
        }
        return GLib.SOURCE_CONTINUE;
    }

    // The icon nearest the pointer is drawn on top and gets the tooltip.
    // Which icon should the applet think the pointer is on? On a panel icon: that
    // one (the applet knows). On an icon's thumbnails or in the gap to them: that
    // icon. Elsewhere on the zooms: the focused one. A change lets the old one go
    // (its thumbnails close); being off the panel icons tells the applet the
    // pointer is still on the target. menuLeft: the pointer just left a menu, so
    // the applet has started closing it: tell it again.
    _fisheyeMenuSync(engaged, menuLeft) {
        const fe = this._fe;
        if (!fe) return;
        const [px, py] = global.get_pointer();
        const isIn = r => !!r && px >= r.x1 && px < r.x2 && py >= r.y1 && py < r.y2;
        const inArea = isIn(fe.area);
        let owner = null, mrect = null;
        for (let l of fe.launchers) {
            const r = l._menuRect();
            if (r) { owner = l; mrect = r; break; }
        }
        const inMenu = isIn(mrect);
        const inBridge = owner ? isIn(unionRect(owner.hoverRect, mrect)) : false;
        const hovered = fe.launchers.find(l => l.actor && l.actor.hover) || null;
        let target = null;
        if (engaged && (inArea || inBridge)) {
            if (hovered) target = hovered;
            else if (owner && (inMenu || (inBridge && !inArea))) target = owner;
            else target = fe.focus;
        }
        if (fe.menuTarget !== target) {
            if (fe.menuTarget) fe.menuTarget._zoomLeft();
            fe.menuTarget = target;
            fe.onZoom = false;
        }
        if (menuLeft) fe.onZoom = false;
        if (!target || hovered || inMenu) fe.onZoom = false;
        else if (!fe.onZoom) { fe.onZoom = true; target._zoomEnter(); }
    }

    _fisheyeFocus(l) {
        const fe = this._fe;
        if (fe.focus === l) return;
        const wasShowing = fe.focus && fe.focus._tipShowing();
        if (fe.focus) fe.focus._hideTip();
        fe.focus = l;
        if (!l) return;
        Main.uiGroup.set_child_above_sibling(l.overlay, null);
        l._keepUnder(l.overlay);
        if (wasShowing) l._showTipNow();
        else l._scheduleTip();
    }

    // A zoomed icon moved with the panel: the area that keeps Fisheye going too.
    _fisheyeMoved() {
        const fe = this._fe;
        if (!fe) return;
        let r = null, z = null;
        for (let l of fe.launchers) {
            r = unionRect(r, l.hoverRect);
            z = unionRect(z, l.zoneRect);
        }
        if (r) fe.area = r;
        if (z) {
            fe.zoneRect = z;
            if (fe.zone) {
                fe.zone.set_position(z.x1, z.y1);
                fe.zone.set_size(z.x2 - z.x1, z.y2 - z.y1);
            }
        }
    }

    _fisheyeAddZone() {
        const fe = this._fe;
        const r = fe.zoneRect;
        const zone = new St.Widget({ reactive: true });
        zone.set_position(r.x1, r.y1);
        zone.set_size(r.x2 - r.x1, r.y2 - r.y1);
        zone.connect("button-release-event", (actor, event) => {
            if (event.get_button() === 1 && this._fe && this._fe.focus) {
                this._fe.focus._clicked();
                this._fe.focus.launch();
            }
            return Clutter.EVENT_STOP;
        });
        Main.layoutManager.addChrome(zone, { affectsInputRegion: true });
        fe.zone = zone;
    }

    fisheyeStop() {
        const fe = this._fe;
        if (!fe) return;
        this._fe = null;
        if (fe.timerId) GLib.source_remove(fe.timerId);
        for (let l of fe.launchers) l._zoomLeft();
        if (fe.zone) {
            try { Main.layoutManager.removeChrome(fe.zone); } catch (e) {}
            fe.zone.destroy();
        }
        for (let l of fe.launchers) l.fisheyeEnd();
    }

    // ---- neighbor lift ---------------------------------------------------------

    get nudgeOn() {
        return (this.neighborLift || 0) > 0 && NUDGE_STYLES.includes(this.zoomStyle);
    }

    nudgeStart() {
        if (this._nudge || this.dragHold || !this.nudgeOn || this.launchers.length < 2) return;
        // Area that keeps it going: the launchers, plus room above them for zoomed icons.
        let r = null;
        const centers = [];
        for (let l of this.launchers) {
            const [x, y] = l.actor.get_transformed_position();
            const [w, h] = l.actor.get_transformed_size();
            r = unionRect(r, { x1: x, y1: y, x2: x + w, y2: y + h });
            centers.push(l.panelCenter());
        }
        const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const extra = (this.zoomSize + this.lift) * sf + HOVER_MARGIN;
        switch (this.orientation) {
            case St.Side.TOP:   r.y2 += extra; break;
            case St.Side.LEFT:  r.x2 += extra; break;
            case St.Side.RIGHT: r.x1 -= extra; break;
            default:            r.y1 -= extra; break;
        }
        centers.sort((p, q) => p - q);
        const pitch = (centers[centers.length - 1] - centers[0]) / (centers.length - 1);
        this._nudge = { area: r, pitch: pitch, misses: 0, last: nowMs(), timerId: 0 };
        this._nudge.timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FISHEYE_TICK_MS, () => this._nudgeTick());
        this._nudgeTick();
    }

    _nudgeTick() {
        const n = this._nudge;
        if (!n) return GLib.SOURCE_REMOVE;
        const now = nowMs();
        const dt = Math.max(1, now - n.last);
        n.last = now;

        const [px, py] = global.get_pointer();
        const a = n.area;
        const inside = px >= a.x1 && px < a.x2 && py >= a.y1 && py < a.y2;
        n.misses = inside ? 0 : n.misses + 1;
        const engaged = n.misses < FISHEYE_EXIT_MISSES && this.nudgeOn;

        const pos = this._isVertical() ? py : px;
        // The setting is for Normal speed: slower speeds lift more, faster less.
        const amount = Math.min(60, (this.neighborLift || 0) * (SPEED[this.speed] || 1.0)) / 100;
        const k = 1 - Math.exp(-dt / (FISHEYE_FOLLOW_MS * (SPEED[this.speed] || 1.0)));
        let settled = true, begun = false;
        for (let l of this.launchers) {
            if (l.state !== "nudge" && l.state !== "idle") continue;   // zooming: its own animation
            let target = 0;
            if (engaged) {
                const d = Math.min(1, Math.abs(pos - l.panelCenter()) / (NUDGE_REACH * n.pitch));
                target = amount * 0.5 * (1 + Math.cos(Math.PI * d));
            }
            if (l.state === "idle") {
                if (target < 0.002) continue;
                if (!l.nudgeBegin()) continue;
                begun = true;
            }
            let f = l.nf + (target - l.nf) * k;
            if (Math.abs(target - f) < 0.002) f = target;
            if (f <= 0) { l.nudgeEnd(); continue; }
            settled = false;
            l.nudgeSet(f);
        }
        // Newly set-up neighbors must not cover the zoomed icon.
        if (begun)
            for (let l of this.launchers)
                if (l.state === "in" || l.state === "out")
                    { Main.uiGroup.set_child_above_sibling(l.overlay, null); l._keepUnder(l.overlay); }

        if (!engaged && settled) {
            this.nudgeStop();
            return GLib.SOURCE_REMOVE;
        }
        return GLib.SOURCE_CONTINUE;
    }

    nudgeStop() {
        const n = this._nudge;
        if (!n) return;
        this._nudge = null;
        if (n.timerId) GLib.source_remove(n.timerId);
        for (let l of this.launchers) l.nudgeEnd();
    }

    // A drag has started: stop every effect and take the zoomed copies away.
    dragStop() {
        this.nudgeStop();
        this.fisheyeStop();
        for (let l of this.launchers) l.dragStop();
    }

    _queueRebuild() {
        if (this._rebuildId) return;
        this._rebuildId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._rebuildId = 0;
            try { this._rebuild(); } catch (e) { logError(e); }
            // Already on an icon: zoom it now.
            for (let l of this.launchers)
                if (l.actor && l.actor.hover) { l._onHover(); break; }
            return GLib.SOURCE_REMOVE;
        });
    }

    // The panel's size, icon size or side changed: sizes again, then new zooms.
    _wrapPanelFns() {
        const a = this.stockApplet;
        if (this._panelFns || !a) return;
        this._panelFns = {};
        for (let name of ["on_panel_height_changed", "on_panel_icon_size_changed", "on_orientation_changed"]) {
            const orig = a[name];
            if (typeof orig !== "function") continue;
            this._panelFns[name] = true;
            a[name] = (...args) => {
                const r = orig.apply(a, args);
                try { this._applySizes(); } catch (e) { logError(e); }
                this._queueRebuild();
                return r;
            };
        }
    }

    _unwrapPanelFns() {
        const a = this.stockApplet;
        if (this._panelFns && a)
            for (let name in this._panelFns) delete a[name];   // back to the class's own
        this._panelFns = null;
    }

    _queueSync() {
        if (this._syncId) return;
        this._syncId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._syncId = 0;
            this._sync();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Attach to new icons, let go of removed ones; keep the rest as they are.
    _sync() {
        let sources = [];
        try {
            sources = this._sources();
        } catch (e) {
            logError("could not read the applet's icons: " + e);
        }
        try {
            sources = sources.concat(this._joinedSources());
        } catch (e) {
            logError("could not read Show Desktop: " + e);
        }
        const seen = new Set();
        let changed = false;
        for (let [key, makeItem] of sources) {
            seen.add(key);
            if (this._byKey.has(key)) continue;
            try {
                this._byKey.set(key, new ZoomLauncher(this, makeItem()));
                changed = true;
            } catch (e) {
                logError("could not attach to an icon: " + e);
            }
        }
        for (let [key, l] of this._byKey) {
            if (seen.has(key)) continue;
            if (this._fe || this._nudge) { this.nudgeStop(); this.fisheyeStop(); }
            l.destroy();
            this._byKey.delete(key);
            changed = true;
        }
        this.launchers = Array.from(this._byKey.values());
        if (changed && this.debugLog)
            global.log(LOG + this.constructor.name + " attached to " + this.launchers.length + " icons");
    }

    // Settings changed: start again from scratch.
    _rebuild() {
        this.nudgeStop();
        this.fisheyeStop();
        for (let l of this._byKey.values()) l.destroy();
        this._byKey.clear();
        this.launchers = [];
        this._sync();
    }

    destroy() {
        if (this._syncId) GLib.source_remove(this._syncId);
        this._syncId = 0;
        if (this._rebuildId) GLib.source_remove(this._rebuildId);
        this._rebuildId = 0;
        this._unwrapPanelFns();
        this._unwatchAll(null);
        this.nudgeStop();
        this.fisheyeStop();
        for (let l of this._byKey.values()) l.destroy();
        this._byKey.clear();
        this.launchers = [];
        try { this._restoreSizes(); } catch (e) { logError(e); }
    }
}

// ---- Cinnamon's Panel Launchers ----------------------------------------------------

class PanelLaunchersHost extends ZoomHost {
    constructor(ext, stockApplet) {
        super(ext, stockApplet);
        this._applySizes();
        this._wrapPanelFns();
        // It rebuilds its launchers when its list, icon size or orientation changes.
        this._watch(stockApplet.myactor);
        this._sync();
    }

    get prefix() { return "pl-"; }
    get iconSize() { return this.stockApplet.icon_size || 24; }

    _sources() {
        const list = this.stockApplet._launchers || [];
        return list
            .filter(l => l && l.actor && l.icon && l.getAppInfo)
            .map(l => [l, () => panelLauncherItem(l)]);
    }

    // Spacing between launchers: the box's own spacing plus ours.
    _applySizes() {
        this._setSpacing();
    }

    _setSpacing() {
        const box = this.stockApplet.myactor;
        if (!box) return;
        if (this._boxStyle === undefined) this._boxStyle = box.style;
        box.style = this._boxStyle;
        const extra = this.spacingExtra;
        if (extra > 0) {
            const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
            const base = Math.round(box.get_theme_node().get_length("spacing") / sf);
            box.style = (this._boxStyle || "") + "spacing: " + (base + extra) + "px;";
        }
    }

    _restoreSizes() {
        const a = this.stockApplet;
        if (!a) return;
        if (this._boxStyle !== undefined && a.myactor) a.myactor.style = this._boxStyle;
        this._boxStyle = undefined;
    }
}

function panelLauncherItem(stock) {
    const info = stock.getAppInfo();
    return {
        actor: stock.actor,
        draggable: stock._draggable || null,
        icon: stock.icon,            // the icon itself, not its padded box
        gicon: info ? info.get_icon() : null,
        name: info ? info.get_display_name() : "",
        launch: () => stock.launch(),
        // Its tooltip would sit under the zoomed icon: ours rides on top instead.
        attach: (host) => {
            if (host.showTooltips && stock._tooltip) stock._tooltip.preventShow = true;
            // Its own click animation (3 dips on the icon) would play after ours:
            // only when our click animation is Off.
            const proto = Object.getPrototypeOf(stock);
            if (typeof proto._animateIcon === "function")
                stock._animateIcon = (...args) => {
                    if (host.clickStyle === "off") return proto._animateIcon.apply(stock, args);
                };
        },
        detach: () => {
            if (stock._tooltip) stock._tooltip.preventShow = false;
            delete stock._animateIcon;      // back to the class's own
        }
    };
}

// ---- Cinnamon's Grouped Window List ------------------------------------------------

class GroupedWindowListHost extends ZoomHost {
    constructor(ext, stockApplet) {
        super(ext, stockApplet);
        // Workspaces are swapped in and out of the applet; apps come and go in each.
        this._watch(stockApplet.actor);
        this._applySizes();
        this._wrapPanelFns();
        // A new window can bring a new app icon: look again once the applet
        // has settled it, in case it slipped past the container watch.
        this._winTimers = new Set();
        this._winCreatedId = global.display.connect("window-created", () => {
            for (let ms of [300, 1500]) {
                const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                    this._winTimers.delete(id);
                    this._queueSync();
                    return GLib.SOURCE_REMOVE;
                });
                this._winTimers.add(id);
            }
        });
        this._sync();
    }

    destroy() {
        if (this._winCreatedId) global.display.disconnect(this._winCreatedId);
        this._winCreatedId = 0;
        for (let id of this._winTimers) GLib.source_remove(id);
        this._winTimers.clear();
        super.destroy();
    }

    get iconSize() {
        for (let g of this._groups())
            if (g.iconSize > 0) return g.iconSize;
        return 24;
    }

    _groups() {
        const out = [];
        for (let l of gwlLists(this.stockApplet)) out.push(...l.groups);
        return out.filter(g => g && g.actor && g.iconBox && g.groupState);
    }

    get prefix() { return "gwl-"; }

    // Spacing: the applet sets each icon's margin in its setMargin (also when
    // the panel changes); we wrap that on each icon so ours wins, and undo it
    // when done.
    _applySizes() {
        const extra = this.spacingExtra;
        for (let g of this._groups()) this._spaceGroup(g, extra);
    }

    _spaceGroup(g, extra) {
        if (!g._xlps) {
            if (extra === 0) return;      // nothing to change
            const orig = g.setMargin;
            g._xlps = { applied: 0 };
            g.setMargin = () => {
                orig.call(g);
                const ex = this.spacingExtra;
                if (ex <= 0) return;
                const dir = g.state.isHorizontal ? "right" : "bottom";
                let sp = parseInt(g.state.appletActor.get_theme_node().get_length("spacing"));
                if (!sp) sp = 6;
                g.actor.style = (g.actor.style || "") + "margin-" + dir + ":" + (sp + ex) + "px;";
            };
        }
        if (g._xlps.applied !== extra) {
            g._xlps.applied = extra;
            // Its setActorAttributes resets the style and calls setMargin.
            try { g.setActorAttributes(); } catch (e) { logError(e); }
        }
    }

    _restoreSizes() {
        const a = this.stockApplet;
        if (!a) return;
        for (let l of gwlLists(a)) {
            for (let g of l.groups) {
                if (!g || !g._xlps) continue;
                const changed = g._xlps.applied !== 0;
                delete g.setMargin;              // back to the class's own
                delete g._xlps;
                if (changed) { try { g.setActorAttributes(); } catch (e) {} }
            }
        }
    }

    _sources() {
        // Follow every workspace's list of apps.
        const containers = new Set([this.stockApplet.actor]);
        for (let l of gwlLists(this.stockApplet))
            if (l.container) containers.add(l.container);
        this._unwatchAll(containers);
        for (let c of containers) this._watch(c);
        const extra = this.spacingExtra;
        const groups = this._groups();
        for (let g of groups) this._spaceGroup(g, extra);   // new apps too
        return groups.map(g => [g, () => groupItem(g)]);
    }
}

// The applet's lists of app buttons, one per workspace. Cinnamon 6.4 and newer
// keep them in applet.workspaces (each with appGroups and container); 6.0 and
// 6.2 in applet.appLists (each with appList and actor).
function gwlLists(a) {
    if (!a) return [];
    if (a.workspaces)
        return a.workspaces.filter(ws => ws)
            .map(ws => ({ groups: ws.appGroups || [], container: ws.container }));
    if (a.appLists)
        return a.appLists.filter(l => l)
            .map(l => ({ groups: l.appList || [], container: l.actor }));
    return [];
}

// ---- Window List (window-list@cinnamon.org) -------------------------------------

class WindowListHost extends ZoomHost {
    constructor(ext, stockApplet) {
        super(ext, stockApplet);
        this._applySizes();
        this._wrapPanelFns();
        // Buttons come and go with windows (and workspaces) in this container.
        this._watch(stockApplet.manager_container);
        this._sync();
    }

    get prefix() { return "wl-"; }
    get iconSize() { return this.stockApplet.icon_size || 24; }

    _sources() {
        return (this.stockApplet._windows || [])
            .filter(w => w && w.actor && w._iconBox && w.metaWindow)
            .map(w => [w, () => windowListItem(w)]);
    }

    // Spacing: the buttons' layout manager.
    _applySizes() {
        const m = this.stockApplet.manager;
        if (m && "spacing" in m) {
            if (this._baseSpacing === undefined) this._baseSpacing = m.spacing;
            m.spacing = this._baseSpacing + Math.round(this.spacingExtra * (global.ui_scale || 1));
        }
    }

    _restoreSizes() {
        const a = this.stockApplet;
        if (!a) return;
        if (a.manager && this._baseSpacing !== undefined) a.manager.spacing = this._baseSpacing;
        this._baseSpacing = undefined;
    }
}

// One Window List button. Only its icon zooms; the title stays in the panel.
// The icon a Slicer box shows: its themed picture, or null when it shows a
// window's own picture (not an St.Icon) or nothing.
function boxGicon(box) {
    const child = box && box.get_child ? box.get_child() : null;
    if (!(child instanceof St.Icon)) return null;
    if (child.gicon) return child.gicon;
    return child.icon_name ? new Gio.ThemedIcon({ name: child.icon_name }) : null;
}

function boxHasWindowIcon(box) {
    const child = box && box.get_child ? box.get_child() : null;
    return !!child && !(child instanceof St.Icon);
}

function wlGicon(btn) {
    let gicon = boxGicon(btn._iconBox);
    if (!gicon && btn.app) {
        const info = btn.app.get_app_info ? btn.app.get_app_info() : null;
        if (info) gicon = info.get_icon();
    }
    return gicon;
}

function windowListItem(btn) {
    const gicon = wlGicon(btn);
    const title = () => {
        try { return btn.metaWindow.get_title() || ""; } catch (e) { return ""; }
    };
    const isPreview = tt => !!(tt && tt.thumbnailBin);
    // Its title tooltip would sit under the zoomed icon: ours rides on top.
    const quietTitleTip = () => {
        const tt = btn._tooltip;
        if (tt && !isPreview(tt) && !Object.prototype.hasOwnProperty.call(tt, "show")) {
            tt.show = () => {};
            tt.hide();
        }
    };
    return {
        actor: btn.actor,
        draggable: btn._draggable || null,
        icon: btn._iconBox,          // the applet swaps the icon inside; the box stays
        // The box can be a pixel taller than the icon it holds: place by the icon.
        measure: () => btn._iconBox.get_child(),
        gicon: gicon,
        liveGicon: () => wlGicon(btn),
        hasWindowIcon: () => boxHasWindowIcon(btn._iconBox),
        windowIcon: (size) => btn.app ? btn.app.create_icon_texture_for_window(size, btn.metaWindow) : null,
        name: title(),
        tipText: title,              // window titles change
        tipWanted: () => btn._applet.windowHover === "title",
        // Thumbnails: theirs, lifted above the zoom and moved out past it.
        preview: () => isPreview(btn._tooltip) ? btn._tooltip : null,
        onHover: quietTitleTip,      // (its tooltip is remade when the setting changes)
        attach: () => quietTitleTip(),
        detach: () => {
            const tt = btn._tooltip;
            if (tt && Object.prototype.hasOwnProperty.call(tt, "show")) delete tt.show;
        },
        launch: () => { try { btn._toggleWindow(false); } catch (e) {} },
        zonePress: (event) => btn._onButtonPress(btn.actor, event),
        zoneRelease: (event) => btn._onButtonRelease(btn.actor, event),
        menu: () => btn.rightClickMenu || null,
        badges: () => [btn.notificationsBadge]
    };
}

function groupGicon(group) {
    let gicon = boxGicon(group.iconBox);
    const info = group.groupState ? group.groupState.appInfo : null;
    if (!gicon && info) gicon = info.get_icon();
    return gicon;
}

function groupItem(group) {
    const gicon = groupGicon(group);
    return {
        actor: group.actor,
        draggable: group._draggable || null,
        icon: group.iconBox,         // the applet swaps the icon inside; the box stays
        // Where the picture is really drawn: the box (a Cinnamon.Slicer, as in
        // Window List) can draw it a pixel off when the icon is larger than it.
        measure: () => group.iconBox.get_child(),
        followButton: true,          // its own launch animation scales the box
        gicon: gicon,
        liveGicon: () => groupGicon(group),
        hasWindowIcon: () => boxHasWindowIcon(group.iconBox),
        windowIcon: (size) => {
            const st = group.groupState;
            const win = st.lastFocused || (st.metaWindows || [])[0];
            return st.app && win ? st.app.create_icon_texture_for_window(size, win) : null;
        },
        name: group.groupState.appName || "",
        // Its name tooltip (shown for apps without windows) would sit under the
        // zoomed icon: ours rides on top instead. Apps with windows show thumbnails.
        tipWanted: () => !(group.groupState.metaWindows && group.groupState.metaWindows.length),
        attach: (host) => {
            const tt = group.groupState.tooltip;
            if (host.showTooltips && tt) tt.show = () => {};
            // Its own launch animation: only when our click animation is Off.
            const proto = Object.getPrototypeOf(group);
            if (typeof proto.animate === "function")
                group.animate = (...args) => {
                    if (host.clickStyle === "off") return proto.animate.apply(group, args);
                };
        },
        detach: () => {
            delete group.animate;           // back to the class's own
            const tt = group.groupState ? group.groupState.tooltip : null;
            if (tt && Object.prototype.hasOwnProperty.call(tt, "show")) delete tt.show;
        },
        // Pointer moved from the panel icon onto its zoom, or off the zoom.
        zoomEnter: () => { if (group.hoverMenu) group.hoverMenu.onMenuEnter(null); },
        zoomLeave: () => { if (group.hoverMenu) group.hoverMenu.onMenuLeave(null); },
        launch: () => group.launchNewInstance(),
        // A click on the zoomed part acts exactly like a click on the panel icon.
        zonePress: (event) => group.onAppButtonPress(group.actor, event),
        zoneRelease: (event) => group.onAppButtonRelease(group.actor, event),
        menu: () => group.hoverMenu || null,
        badges: () => [group.windowsBadge || group.badge, group.notificationsBadge]   // 6.0–6.2: badge
    };
}

// ---- One-icon applets joined to the zoomed applet next to them ---------------
// Show Desktop, and the menu button of Cinnamon's Menu or Cinnamenu.

// A symbolic icon is drawn in the theme's color for the panel icon: give the
// zoomed copy the same color.
function symbolicStyle(ic) {
    try {
        if (!ic || ic.get_icon_type() !== St.IconType.SYMBOLIC) return "";
        const c = ic.get_theme_node().get_foreground_color();
        return "color: rgba(" + c.red + "," + c.green + "," + c.blue + "," + (c.alpha / 255).toFixed(3) + ");";
    } catch (e) { return ""; }
}

function oneIconItem(applet, host, fallbackName) {
    const icon = applet._applet_icon;
    let gicon = icon ? icon.gicon : null;
    if (!gicon && icon && icon.icon_name) gicon = new Gio.ThemedIcon({ name: icon.icon_name });
    const tt = applet._applet_tooltip;
    const tipText = () => {
        try { return tt._tooltip.get_text() || ""; } catch (e) { return ""; }
    };
    return {
        actor: applet.actor,
        draggable: applet._draggable || null,
        icon: applet._applet_icon_box || icon,
        // The box can be larger than the icon (Menu): place by the icon.
        measure: () => applet._applet_icon,
        ownSize: () => applet._applet_icon ? applet._applet_icon.icon_size : 0,
        gicon: gicon,
        iconStyle: () => symbolicStyle(applet._applet_icon),
        name: tipText() || fallbackName,
        tipText: tipText,
        attach: (h) => {
            // Its tooltip would sit under the zoomed icon: ours rides on top.
            if (h.showTooltips && tt) { tt.show = () => {}; tt.hide(); }
        },
        detach: () => {
            if (tt && Object.prototype.hasOwnProperty.call(tt, "show")) delete tt.show;
        },
        launch: () => applet.on_applet_clicked(null),
        // A click on the zoomed part acts exactly like a click on the panel icon
        // (applets act on press: left, middle and right).
        zonePress: (event) => applet._onButtonPressEvent(applet.actor, event),
        zoneRelease: () => {},
        // Its right-click menu stays above the zoom.
        menu: () => applet._applet_context_menu || null
    };
}

function showDesktopItem(applet, host) {
    return oneIconItem(applet, host, _("Show Desktop"));
}

// The menu button: the menu itself is large and opens right beside the icon,
// so the zoom gets out of the way while it is open (and doesn't start then).
function menuButtonItem(applet, host) {
    const item = oneIconItem(applet, host, _("Menu"));
    const menu = applet.menu;
    const isOpen = () => !!(menu && menu.isOpen);
    let openId = 0;
    const attach = item.attach, detach = item.detach;
    item.blocked = isOpen;
    item.attach = (h) => {
        attach(h);
        if (!menu || typeof menu.connect !== "function") return;
        openId = menu.connect("open-state-changed", (m, open) => {
            if (!open) return;
            const l = h._byKey ? h._byKey.get(applet) : null;
            if (h._fe) h.fisheyeStop();
            if (h._nudge) h.nudgeStop();
            if (l) { l._hideTip(); l.zoomOut(); }
        });
    };
    item.detach = () => {
        if (openId) { try { menu.disconnect(openId); } catch (e) {} }
        openId = 0;
        detach();
    };
    return item;
}

// Applets that can join, each with its switch on the General page.
const JOINABLE = [
    { uuid: "show-desktop@cinnamon.org", key: "join-show-desktop", make: showDesktopItem },
    { uuid: "menu@cinnamon.org", key: "join-menu", make: menuButtonItem },
    { uuid: "Cinnamenu@json", key: "join-menu", make: menuButtonItem },
];

// Decoration-only applets a join reaches across (Mint puts a separator
// between the menu and the window list).
const PASS_OVER = ["separator@cinnamon.org", "spacer@cinnamon.org"];

// Cinnamon applets we add the zoom to.
const TARGETS = [
    { uuid: "panel-launchers@cinnamon.org", prefix: "pl-", Host: PanelLaunchersHost, ready: a => !!a.myactor },
    { uuid: "grouped-window-list@cinnamon.org", prefix: "gwl-", Host: GroupedWindowListHost, ready: a => !!(a.workspaces || a.appLists) },
    { uuid: "window-list@cinnamon.org", prefix: "wl-", Host: WindowListHost, ready: a => !!a.manager_container },
];

class ZoomExtension {
    constructor(meta) {
        this.meta = meta;
        this.hosts = new Map();
        this._panelIds = [];
        this._scanIds = [];
        this._appletsId = 0;
    }

    enable() {
        this.settings = new Settings.ExtensionSettings(this, this.meta.uuid);
        for (let [key, prop] of SHARED_KEYS)
            this.settings.bind(key, prop, () => this._rebuildAll());
        // Each applet's own page: only its hosts change.
        for (let t of TARGETS)
            for (let key of APPLET_KEYS)
                this.settings.connect("changed::" + t.prefix + key, () => this._appletKeyChanged(t.prefix, key));
        for (let key of new Set(JOINABLE.map(j => j.key)))
            this.settings.connect("changed::" + key, () => this._assignJoined());

        // Notice applets being added, removed or moved, also on new panels.
        this._appletsId = global.settings.connect("changed::enabled-applets", () => this._queueScan());
        for (let p of Main.panelManager.getPanels()) {
            if (!p) continue;
            for (let box of [p._leftBox, p._centerBox, p._rightBox]) {
                if (!box) continue;
                for (let sig of ["actor-added", "actor-removed"])
                    this._panelIds.push([box, box.connect(sig, () => this._queueScan())]);
            }
        }
        // Stop zooming while anything is dragged (reordering launchers, files...).
        this.dragHold = false;
        this._dragPhase = null;
        this._dragMonitor = { dragMotion: () => this._onDragMotion() };
        DND.addDragMonitor(this._dragMonitor);
        this._scan();
    }

    _onDragMotion() {
        // Any drag at all (files, apps from the menu...): also catches drags that
        // don't start on one of our icons.
        if (this._dragPhase !== "dragging") this.dragBegin();
        return DND.DragMotionResult.CONTINUE;
    }

    // A drag has started. Stop and remove every zoom, and keep everything still
    // until the drag is over and the pointer has left the icon it ended on
    // (Cinnamon marks the dropped icon hovered again, but has not moved it yet).
    dragBegin() {
        this.dragHold = true;
        this._dragPhase = "dragging";
        this._heldOn = null;
        for (let h of this.hosts.values()) {
            try { h.dragStop(); } catch (e) { logError(e); }
        }
        if (this._dragPollId) return;
        this._dragPollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DRAG_CHECK_MS, () => this._dragCheck());
    }

    _dragCheck() {
        const now = nowMs();
        if (this._dragPhase === "dragging") {
            if (DND.isDragging()) return GLib.SOURCE_CONTINUE;
            this._dragPhase = "settling";       // let the panel finish laying out
            this._dragEnded = now;
            return GLib.SOURCE_CONTINUE;
        }
        if (this._dragPhase === "settling") {
            if (DND.isDragging()) { this._dragPhase = "dragging"; return GLib.SOURCE_CONTINUE; }
            if (now - this._dragEnded < DRAG_SETTLE_MS) return GLib.SOURCE_CONTINUE;
            this._heldOn = this._hoveredLaunchers()[0] || null;
            this._dragPhase = "held";
        }
        // "held": wait for the pointer to leave the icon it was over at the drop.
        const l = this._heldOn;
        if (l && l.actor && l.actor.hover && !DND.isDragging()) return GLib.SOURCE_CONTINUE;
        if (DND.isDragging()) { this._dragPhase = "dragging"; return GLib.SOURCE_CONTINUE; }
        this._dragPollId = 0;
        this._dragRelease();
        return GLib.SOURCE_REMOVE;
    }

    _hoveredLaunchers() {
        const out = [];
        for (let h of this.hosts.values())
            for (let l of h.launchers)
                if (l.actor && l.actor.hover) out.push(l);
        return out;
    }

    _dragRelease() {
        const held = this._heldOn;
        this._heldOn = null;
        this._dragPhase = null;
        this.dragHold = false;
        // Already on another icon: zoom it as if the pointer had just come in.
        for (let l of this._hoveredLaunchers())
            if (l !== held) l._onHover();
    }

    // Look for applets again once the panel is idle, and a few more times
    // after that: a newly added applet builds its icons a moment later.
    _queueScan() {
        this._cancelScans();
        this._scanIds = SCAN_RETRY_MS.map(ms => {
            const run = () => {
                this._scanIds = this._scanIds.filter(x => x !== id);
                this._scan();
                return GLib.SOURCE_REMOVE;
            };
            const id = ms === 0 ? GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, run)
                                : GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, run);
            return id;
        });
    }

    _cancelScans() {
        for (let id of (this._scanIds || [])) GLib.source_remove(id);
        this._scanIds = [];
    }

    _scan() {
        const seen = new Set();
        for (let t of TARGETS) {
            let running = [];
            try {
                running = AppletManager.getRunningInstancesForUuid(t.uuid) || [];
            } catch (e) {
                logError("could not list " + t.uuid + " applets: " + e);
            }
            if (!this.settings.getValue(t.prefix + "enabled")) running = [];   // Off: left as Cinnamon draws it
            for (let a of running) {
                if (!a || !t.ready(a)) continue;
                seen.add(a);
                if (!this.hosts.has(a)) this.hosts.set(a, new t.Host(this, a));
            }
        }
        for (let [a, h] of this.hosts) {
            if (!seen.has(a)) {
                h.destroy();
                this.hosts.delete(a);
            }
        }
        this._assignJoined();
    }

    // Show Desktop and the menu button join the zoomed applet right beside them
    // in the same panel zone: the one before (left, or above) if there are two.
    _assignJoined() {
        const want = new Map();     // host -> [{ applet, make }]
        const byActor = new Map();
        for (let [a, h] of this.hosts) if (a && a.actor) byActor.set(a.actor, h);
        const joining = [];         // [applet, make]
        for (let j of JOINABLE) {
            if (!this.settings.getValue(j.key)) continue;
            let list = [];
            try {
                list = AppletManager.getRunningInstancesForUuid(j.uuid) || [];
            } catch (e) {
                logError("could not list " + j.uuid + " applets: " + e);
            }
            for (let a of list) if (a && a.actor) joining.push([a, j.make]);
        }
        // Joining applets side by side form a chain: Menu, Show Desktop,
        // Launchers all join the Launchers. Separators and spacers don't break it.
        const chain = new Set(joining.map(([a]) => a.actor));
        for (let uuid of PASS_OVER) {
            try {
                for (let a of (AppletManager.getRunningInstancesForUuid(uuid) || []))
                    if (a && a.actor) chain.add(a.actor);
            } catch (e) {}
        }
        for (let [a, make] of joining) {
            const h = this._neighborHost(a, byActor, chain);
            if (!h) continue;
            if (!want.has(h)) want.set(h, []);
            want.get(h).push({ applet: a, make: make });
        }
        for (let h of this.hosts.values()) {
            try { h.setJoined(want.get(h) || []); } catch (e) { logError(e); }
        }
    }

    // The zoomed applet reached from this one through shown applets on one
    // side, passing over other joining applets and separators (chain); the
    // side before first.
    _neighborHost(applet, byActor, chain) {
        const actor = applet && applet.actor;
        const box = actor ? actor.get_parent() : null;
        if (!box) return null;
        const kids = box.get_children();
        const i = kids.indexOf(actor);
        if (i < 0) return null;
        const reach = step => {
            for (let j = i + step; j >= 0 && j < kids.length; j += step) {
                const k = kids[j];
                if (!k.visible) continue;              // hidden ones take no room
                if (byActor.has(k)) return byActor.get(k);
                if (!chain.has(k)) return null;        // any other applet ends it
            }
            return null;
        };
        return reach(-1) || reach(1);
    }

    _appletKeyChanged(prefix, key) {
        if (key === "enabled") { this._scan(); return; }
        for (let h of this.hosts.values()) {
            if (h.prefix !== prefix) continue;
            try {
                if (key === "spacing") h._applySizes();
                h._rebuild();
            } catch (e) { logError(e); }
        }
    }

    _rebuildAll() {
        for (let h of this.hosts.values()) h._rebuild();
    }

    disable() {
        if (this._dragMonitor) DND.removeDragMonitor(this._dragMonitor);
        this._dragMonitor = null;
        if (this._dragPollId) GLib.source_remove(this._dragPollId);
        this._dragPollId = 0;
        this._cancelScans();
        if (this._appletsId) global.settings.disconnect(this._appletsId);
        this._appletsId = 0;
        for (let [box, id] of this._panelIds) {
            try { box.disconnect(id); } catch (e) {}
        }
        this._panelIds = [];
        for (let h of this.hosts.values()) h.destroy();
        this.hosts.clear();
        if (this.settings) this.settings.finalize();
        this.settings = null;
    }
}

let extension = null;

function init(metadata) {
    extension = new ZoomExtension(metadata);
}

function enable() {
    extension.enable();
}

function disable() {
    extension.disable();
}
