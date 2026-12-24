const Main = imports.ui.main;
const Settings = imports.ui.settings;
const Clutter = imports.gi.Clutter;
const St = imports.gi.St;
const GLib = imports.gi.GLib;

const UUID = "ScaldingCorners@legit";

let settings = null;
let trackerId = null;
let stageSignalId = null;
let rippleEnforcerId = null;
let lastAnimTime = 0;
let wasInCorner = false;

let history = new Array();
const MAX_SAMPLES = 6;
let activeActors = new Set();

let config = {
    minFlickSpeed: 120,
    enableCustomAnim: true,
    animStyle: "scalding-burst",
    animColor: "rgb(255, 140, 20)",
    animOpacity: 80,
    animSize: 140,
    animDuration: 450
};

const PREFIXES = new Array("tl", "tr", "bl", "br");
PREFIXES.forEach(p => {
    config[p + "_custom"] = false;
    config[p + "_speed"] = 120;
    config[p + "_anim_on"] = true;
    config[p + "_style"] = "scalding-burst";
    config[p + "_color"] = "rgb(255, 140, 20)";
    config[p + "_opacity"] = 80;
    config[p + "_size"] = 140;
    config[p + "_duration"] = 450;
});

function getCornerConfig(prefix) {
    if (config[prefix + "_custom"]) {
        return {
            speed: config[prefix + "_speed"],
            animOn: config[prefix + "_anim_on"],
            style: config[prefix + "_style"],
            color: config[prefix + "_color"],
            opacity: config[prefix + "_opacity"],
            size: config[prefix + "_size"],
            duration: config[prefix + "_duration"]
        };
    }
    return {
        speed: config.minFlickSpeed,
        animOn: config.enableCustomAnim,
        style: config.animStyle,
        color: config.animColor,
        opacity: config.animOpacity,
        size: config.animSize,
        duration: config.animDuration
    };
}

function colorWithAlpha(colorStr, baseOpacityPct, alphaMultiplier) {
    let alpha = Math.max(0.0, Math.min(1.0, (baseOpacityPct / 100.0) * alphaMultiplier));
    let parts = colorStr.replace(/[^0-9,]/g, "").split(",");
    if (parts.length >= 3) {
        return "rgba(" + parts[0] + ", " + parts[1] + ", " + parts[2] + ", " + alpha.toFixed(2) + ")";
    }
    return colorStr;
}

function getApproachSpeed() {
    if (history.length < 2) return 0;
    let oldest = history[0];
    let newest = history[history.length - 1];
    let dt = (newest.t - oldest.t) / 1000.0;
    if (dt <= 0) return 0;
    let dist = Math.hypot(newest.x - oldest.x, newest.y - oldest.y);
    return (dist / dt) * 25.0;
}

function isCornerEnabled(prefix) {
    let idx = prefix === "tl" ? 0 : prefix === "tr" ? 1 : prefix === "bl" ? 2 : 3;
    try {
        let layout = global.settings.get_strv("hotcorner-layout");
        if (layout && layout.length > idx) {
            let parts = layout[idx].split(":");
            return parts.length >= 2 && parts[1] === "true";
        }
    } catch (e) {}
    return true;
}

function getCornerCoords(x, y) {
    let w = global.screen_width;
    let h = global.screen_height;
    let nearLeft = (x <= 1);
    let nearRight = (x >= w - 2);
    let nearTop = (y <= 1);
    let nearBottom = (y >= h - 2);

    if (!((nearLeft || nearRight) && (nearTop || nearBottom))) return null;

    let prefix = (nearTop ? "t" : "b") + (nearLeft ? "l" : "r");
    if (!isCornerEnabled(prefix)) return null;
    return {
        prefix: prefix,
        cx: nearLeft ? 0 : w,
        cy: nearTop ? 0 : h,
        dirX: nearLeft ? 1 : -1,
        dirY: nearTop ? 1 : -1
    };
}

function enforceRippleSuppression() {
    let anyCustom = config.enableCustomAnim || PREFIXES.some(p => config[p + "_custom"] && config[p + "_anim_on"]);
    if (!anyCustom) return;
    new Array(global.stage, Main.uiGroup).forEach(container => {
        if (!container) return;
        container.get_children().forEach(child => {
            if (child.has_style_class_name && child.has_style_class_name("ripple-box")) {
                if (child.visible || child.opacity > 0) {
                    child.hide();
                    child.opacity = 0;
                }
            }
        });
    });
}

function destroyActorSafe(actor) {
    if (!actor) return;
    activeActors.delete(actor);
    try {
        actor.remove_all_transitions();
        if (actor.get_parent()) actor.get_parent().remove_child(actor);
        actor.destroy();
    } catch (e) {}
}

function spawnActor(opts, defaultDur) {
    if (activeActors.size >= 18) {
        let oldest = activeActors.values().next().value;
        destroyActorSafe(oldest);
    }

    let w = opts.width || 20;
    let h = opts.height || 20;
    let actor = new St.Widget({
        width: w,
        height: h,
        x: (opts.startX !== undefined) ? opts.startX : (opts.cx - w / 2),
        y: (opts.startY !== undefined) ? opts.startY : (opts.cy - h / 2),
        opacity: opts.startOpacity !== undefined ? opts.startOpacity : 255,
        reactive: false
    });

    actor.set_pivot_point(opts.pivotX !== undefined ? opts.pivotX : 0.5, opts.pivotY !== undefined ? opts.pivotY : 0.5);
    if (opts.startScale !== undefined) actor.set_scale(opts.startScale, opts.startScale);

    actor.set_style(opts.style);
    global.stage.add_child(actor);
    activeActors.add(actor);

    let dur = Math.max(100, opts.duration || defaultDur);
    let anim = {
        opacity: opts.endOpacity !== undefined ? opts.endOpacity : 0,
        duration: dur,
        mode: opts.mode || Clutter.AnimationMode.EASE_OUT_QUAD,
        onComplete: () => destroyActorSafe(actor)
    };

    if (opts.endScaleX !== undefined) anim.scale_x = opts.endScaleX;
    if (opts.endScaleY !== undefined) anim.scale_y = opts.endScaleY;
    if (opts.endX !== undefined) anim.x = opts.endX;
    if (opts.endY !== undefined) anim.y = opts.endY;

    actor.ease(anim);
}

function playCustomAnimation(corner, cCfg) {
    if (!cCfg.animOn) return;

    let now = GLib.get_monotonic_time() / 1000.0;
    let cooldown = Math.min(350, Math.max(120, cCfg.duration * 0.6));
    if (now - lastAnimTime < cooldown) return;
    lastAnimTime = now;

    enforceRippleSuppression();

    let { cx, cy, dirX, dirY } = corner;
    let baseSize = 20;
    let targetScale = cCfg.size / baseSize;
    let dur = cCfg.duration;
    let col = cCfg.color;
    let op = cCfg.opacity;

    if (cCfg.style === "scalding-burst") {
        let outer = colorWithAlpha(col, op, 0.65);
        let core = colorWithAlpha(col, op, 1.0);
        spawnActor({
            cx: cx, cy: cy, width: baseSize, height: baseSize,
            style: "background-color: " + outer + "; border-radius: 999px; box-shadow: 0 0 24px " + outer + ";",
            endScaleX: targetScale * 1.15, endScaleY: targetScale * 1.15, duration: dur
        }, dur);
        spawnActor({
            cx: cx, cy: cy, width: baseSize, height: baseSize,
            style: "background-color: " + core + "; border-radius: 999px;",
            endScaleX: targetScale * 0.55, endScaleY: targetScale * 0.55, duration: Math.round(dur * 0.75)
        }, dur);
    } else if (cCfg.style === "shockwave-ring") {
        let ring = colorWithAlpha(col, op, 1.0);
        spawnActor({
            cx: cx, cy: cy, width: baseSize, height: baseSize,
            style: "background-color: transparent; border: 2.5px solid " + ring + "; border-radius: 999px;",
            endScaleX: targetScale, endScaleY: targetScale, duration: dur
        }, dur);
    } else if (cCfg.style === "triple-sonar") {
        let ring = colorWithAlpha(col, op, 0.9);
        new Array(0, 65, 130).forEach((offset, idx) => {
            if (offset >= dur) return;
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, offset, () => {
                if (!cCfg.animOn) return GLib.SOURCE_REMOVE;
                spawnActor({
                    cx: cx, cy: cy, width: baseSize, height: baseSize,
                    style: "background-color: transparent; border: 2px solid " + ring + "; border-radius: 999px;",
                    endScaleX: targetScale * (1.0 - idx * 0.15),
                    endScaleY: targetScale * (1.0 - idx * 0.15),
                    duration: Math.max(120, dur - offset)
                }, dur);
                return GLib.SOURCE_REMOVE;
            });
        });
    } else if (cCfg.style === "macos-bloom") {
        let aura = colorWithAlpha(col, op, 0.45);
        let rim = colorWithAlpha(col, op, 0.25);
        spawnActor({
            cx: cx, cy: cy, width: baseSize, height: baseSize,
            style: "background-color: " + aura + "; border: 1px solid " + rim + "; border-radius: 999px; box-shadow: 0 0 38px " + aura + ";",
            endScaleX: targetScale * 1.35, endScaleY: targetScale * 1.35, duration: Math.round(dur * 1.2)
        }, dur);
    } else if (cCfg.style === "edge-laser") {
        let beam = colorWithAlpha(col, op, 1.0);
        let glow = colorWithAlpha(col, op, 0.6);
        spawnActor({
            startX: dirX === 1 ? 0 : cx - 10, startY: dirY === 1 ? 0 : cy - 4,
            width: 10, height: 4, pivotX: dirX === 1 ? 0.0 : 1.0, pivotY: 0.5,
            style: "background-color: " + beam + "; border-radius: 99px; box-shadow: 0 0 10px " + glow + ";",
            endScaleX: (cCfg.size * 1.2) / 10.0, endScaleY: 1.0, duration: dur
        }, dur);
        spawnActor({
            startX: dirX === 1 ? 0 : cx - 4, startY: dirY === 1 ? 0 : cy - 10,
            width: 4, height: 10, pivotX: 0.5, pivotY: dirY === 1 ? 0.0 : 1.0,
            style: "background-color: " + beam + "; border-radius: 99px; box-shadow: 0 0 10px " + glow + ";",
            endScaleX: 1.0, endScaleY: (cCfg.size * 1.2) / 10.0, duration: dur
        }, dur);
    } else if (cCfg.style === "plasma-implosion") {
        let shell = colorWithAlpha(col, op, 0.75);
        spawnActor({
            cx: cx, cy: cy, width: baseSize, height: baseSize,
            startScale: targetScale, startOpacity: 60,
            style: "background-color: transparent; border: 2px solid " + shell + "; border-radius: 999px; box-shadow: inset 0 0 16px " + shell + ";",
            endScaleX: 0.1, endScaleY: 0.1, endOpacity: 255,
            mode: Clutter.AnimationMode.EASE_IN_QUAD, duration: dur
        }, dur);
    } else if (cCfg.style === "ember-sparks") {
        let spark = colorWithAlpha(col, op, 1.0);
        let coreFlash = colorWithAlpha(col, op, 0.75);
        spawnActor({
            cx: cx, cy: cy, width: 16, height: 16,
            style: "background-color: " + coreFlash + "; border-radius: 999px;",
            endScaleX: 2.2, endScaleY: 2.2, duration: Math.round(dur * 0.5)
        }, dur);

        let angles = new Array(10, 22, 34, 45, 56, 68, 80, 16);
        let dists = new Array(0.95, 1.15, 0.80, 1.25, 0.90, 1.10, 0.85, 0.60);
        let sizes = new Array(9, 10, 8, 11, 8, 10, 9, 7);

        angles.forEach((deg, idx) => {
            let rad = (deg * Math.PI) / 180.0;
            let travel = cCfg.size * 0.85 * dists[idx];
            let sz = sizes[idx];
            spawnActor({
                cx: cx, cy: cy, width: sz, height: sz,
                style: "background-color: " + spark + "; border-radius: 999px;",
                endX: cx + Math.cos(rad) * travel * dirX - (sz / 2),
                endY: cy + Math.sin(rad) * travel * dirY - (sz / 2),
                endScaleX: 0.45, endScaleY: 0.45,
                duration: Math.max(140, Math.round(dur * (0.75 + (idx % 4) * 0.08)))
            }, dur);
        });
    }
}

function init() {}

function enable() {
    settings = new Settings.ExtensionSettings(config, UUID);
    settings.bind("min-flick-speed", "minFlickSpeed", null);
    settings.bind("enable-custom-anim", "enableCustomAnim", null);
    settings.bind("anim-style", "animStyle", null);
    settings.bind("anim-color", "animColor", null);
    settings.bind("anim-opacity", "animOpacity", null);
    settings.bind("anim-size", "animSize", null);
    settings.bind("anim-duration", "animDuration", null);

    PREFIXES.forEach(p => {
        settings.bind(p + "-custom", p + "_custom", null);
        settings.bind(p + "-speed", p + "_speed", null);
        settings.bind(p + "-anim-on", p + "_anim_on", null);
        settings.bind(p + "-style", p + "_style", null);
        settings.bind(p + "-color", p + "_color", null);
        settings.bind(p + "-opacity", p + "_opacity", null);
        settings.bind(p + "-size", p + "_size", null);
        settings.bind(p + "-duration", p + "_duration", null);
    });

    history = new Array();
    wasInCorner = false;

    trackerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10, () => {
        let [nx, ny, mods] = global.get_pointer();
        let now = GLib.get_monotonic_time();
        history.push({ x: nx, y: ny, t: now });
        if (history.length > MAX_SAMPLES) history.shift();
        return GLib.SOURCE_CONTINUE;
    });

    rippleEnforcerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 30, () => {
        enforceRippleSuppression();
        return GLib.SOURCE_CONTINUE;
    });

    stageSignalId = global.stage.connect("captured-event", (actor, event) => {
        let type = event.type();
        if (type === Clutter.EventType.ENTER || type === Clutter.EventType.MOTION || type === Clutter.EventType.LEAVE) {
            let [x, y] = event.get_coords();
            let corner = getCornerCoords(x, y);
            if (corner) {
                let cCfg = getCornerConfig(corner.prefix);
                if (getApproachSpeed() < cCfg.speed) {
                    wasInCorner = false;
                    return Clutter.EVENT_STOP;
                } else if (!wasInCorner) {
                    wasInCorner = true;
                    playCustomAnimation(corner, cCfg);
                }
            } else {
                wasInCorner = false;
            }
        }
        return Clutter.EVENT_PROPAGATE;
    });
}

function disable() {
    if (trackerId) { GLib.source_remove(trackerId); trackerId = null; }
    if (rippleEnforcerId) { GLib.source_remove(rippleEnforcerId); rippleEnforcerId = null; }
    if (stageSignalId) { global.stage.disconnect(stageSignalId); stageSignalId = null; }
    activeActors.forEach(actor => destroyActorSafe(actor));
    activeActors.clear();
    if (settings) { settings.finalize(); settings = null; }
}
