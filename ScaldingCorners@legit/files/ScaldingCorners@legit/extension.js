/*
 * ScaldingCorners@legit
 * Velocity-gated Cinnamon hot corners with optional per-corner animations.
 * Compatible with the HotCorner manager layouts used by Cinnamon 5.x-6.8.
 */

const Clutter = imports.gi.Clutter;
const GLib = imports.gi.GLib;
const Meta = imports.gi.Meta;
const St = imports.gi.St;
const Main = imports.ui.main;
const Settings = imports.ui.settings;

const UUID = "ScaldingCorners@legit";
const CORNER_PREFIXES = ["tl", "tr", "bl", "br"];
const MAX_SAMPLES = 8;

// Sample quickly only while the pointer is moving near an enabled corner, slowly
// otherwise, and not at all once the user is idle.
const FAST_INTERVAL_MS = 10;
const SLOW_INTERVAL_MS = 40;
const NEAR_CORNER_PX = 900;
const IDLE_AFTER_MS = 1000;
const SPEED_WINDOW_US = 25000;

let settings = null;
let enabled = false;
let pointerTimerId = 0;
let pointerInterval = 0;
let idleMonitor = null;
let idleWatchId = 0;
let activeWatchId = 0;
let managerRetryId = 0;
let managerRetryCount = 0;
let managerPatch = null;
let patchedCorners = [];
let pointerHistory = [];
let activeActors = new Set();
let pendingSources = new Set();
let lastAnimationTime = { tl: 0, tr: 0, bl: 0, br: 0 };

function getSetting(key, fallback) {
    if (!settings || !settings.isReady)
        return fallback;

    try {
        const value = settings.getValue(key);
        return value === undefined || value === null ? fallback : value;
    } catch (e) {
        return fallback;
    }
}

function numberSetting(key, fallback, minimum, maximum) {
    const value = Number(getSetting(key, fallback));
    if (!Number.isFinite(value))
        return fallback;
    return Math.max(minimum, Math.min(maximum, value));
}

function getCornerConfig(prefix) {
    const custom = !!getSetting(prefix + "-custom", false);
    const speedKey = custom ? prefix + "-speed" : "min-flick-speed";
    const animKey = custom ? prefix + "-anim-on" : "enable-custom-anim";
    const styleKey = custom ? prefix + "-style" : "anim-style";
    const colorKey = custom ? prefix + "-color" : "anim-color";
    const opacityKey = custom ? prefix + "-opacity" : "anim-opacity";
    const sizeKey = custom ? prefix + "-size" : "anim-size";
    const durationKey = custom ? prefix + "-duration" : "anim-duration";

    return {
        minSpeed: numberSetting(speedKey, 120, 10, 350),
        animOn: !!getSetting(animKey, true),
        style: String(getSetting(styleKey, "scalding-burst")),
        color: String(getSetting(colorKey, "rgb(255, 140, 20)")),
        opacity: numberSetting(opacityKey, 80, 10, 100),
        size: numberSetting(sizeKey, 140, 40, 400),
        duration: numberSetting(durationKey, 450, 150, 1200)
    };
}

function recordPointerSample() {
    try {
        const pointer = global.get_pointer();
        if (!pointer || pointer.length < 2)
            return;

        pointerHistory.push({
            x: Number(pointer[0]),
            y: Number(pointer[1]),
            time: GLib.get_monotonic_time()
        });

        while (pointerHistory.length > MAX_SAMPLES)
            pointerHistory.shift();
    } catch (e) {
        // Pointer sampling can briefly fail during session transitions.
    }
}

function getCornerCenter(corner) {
    const actor = corner && (corner.actor || corner);
    if (!actor)
        return null;

    try {
        let position;
        if (typeof actor.get_transformed_position === "function")
            position = actor.get_transformed_position();
        else
            position = actor.get_position();

        const width = typeof actor.get_width === "function" ? actor.get_width() : 2;
        const height = typeof actor.get_height === "function" ? actor.get_height() : 2;

        return {
            x: Number(position[0]) + Number(width) / 2,
            y: Number(position[1]) + Number(height) / 2
        };
    } catch (e) {
        return null;
    }
}

function getApproachSpeed(corner) {
    recordPointerSample();

    if (pointerHistory.length < 2)
        return 0;

    // Measure from the newest sample that is at least SPEED_WINDOW_US old.
    const end = pointerHistory[pointerHistory.length - 1];
    let start = pointerHistory[0];
    for (let i = pointerHistory.length - 2; i >= 0; i--) {
        if (end.time - pointerHistory[i].time >= SPEED_WINDOW_US) {
            start = pointerHistory[i];
            break;
        }
    }
    const elapsedMs = (end.time - start.time) / 1000;
    if (elapsedMs <= 0)
        return 0;

    const target = getCornerCenter(corner);
    if (!target)
        return 0;

    const toCornerX = target.x - start.x;
    const toCornerY = target.y - start.y;
    const toCornerLength = Math.hypot(toCornerX, toCornerY);
    if (toCornerLength < 1)
        return 0;

    const velocityX = ((end.x - start.x) / elapsedMs) * 25;
    const velocityY = ((end.y - start.y) / elapsedMs) * 25;
    const unitX = toCornerX / toCornerLength;
    const unitY = toCornerY / toCornerLength;

    return Math.max(0, velocityX * unitX + velocityY * unitY);
}

function cancelCornerHoverTimer(corner) {
    if (!corner)
        return;

    const timeoutId = corner.hoverDelayId || corner.hover_delay_id || 0;
    if (!(timeoutId > 0))
        return;

    try {
        GLib.source_remove(timeoutId);
    } catch (e) {
        // The timeout may already have been fired or removed by Cinnamon.
    }

    if ("hoverDelayId" in corner)
        corner.hoverDelayId = 0;
    if ("hover_delay_id" in corner)
        corner.hover_delay_id = 0;
}

function restoreObjectProperty(object, property, descriptor) {
    if (!object)
        return;

    try {
        if (descriptor)
            Object.defineProperty(object, property, descriptor);
        else
            delete object[property];
    } catch (e) {
        global.logError("ScaldingCorners: could not restore " + property + ": " + e);
    }
}

function restoreCornerPatches() {
    for (let patch of patchedCorners) {
        restoreObjectProperty(patch.corner, "_onCornerEntered", patch.enterDescriptor);
        restoreObjectProperty(patch.corner, "rippleAnimation", patch.rippleDescriptor);
    }
    patchedCorners = [];
}

function patchCorner(corner, index) {
    if (!corner || index < 0 || index > 3)
        return;

    const originalEnter = corner._onCornerEntered;
    const originalRipple = corner.rippleAnimation;
    if (typeof originalEnter !== "function" || typeof originalRipple !== "function")
        return;

    const prefix = CORNER_PREFIXES[index];
    const enterDescriptor = Object.getOwnPropertyDescriptor(corner, "_onCornerEntered");
    const rippleDescriptor = Object.getOwnPropertyDescriptor(corner, "rippleAnimation");

    corner._onCornerEntered = function () {
        if (enabled && settings) {
            const config = getCornerConfig(prefix);
            if (getApproachSpeed(this) < config.minSpeed) {
                cancelCornerHoverTimer(this);
                return Clutter.EVENT_PROPAGATE;
            }
        }

        return originalEnter.apply(this, arguments);
    };

    corner.rippleAnimation = function () {
        if (enabled && settings) {
            const config = getCornerConfig(prefix);
            if (config.animOn) {
                playCustomAnimation(this, prefix, config);
                return;
            }
        }

        return originalRipple.apply(this, arguments);
    };

    patchedCorners.push({
        corner: corner,
        enterDescriptor: enterDescriptor,
        rippleDescriptor: rippleDescriptor
    });
}

function patchCurrentCorners(manager) {
    restoreCornerPatches();
    if (!manager || !manager.corners)
        return;

    for (let i = 0; i < 4; i++) {
        const corner = manager.corners[i];
        if (corner)
            patchCorner(corner, i);
    }
}

function restoreManagerPatch() {
    if (!managerPatch)
        return;

    restoreObjectProperty(managerPatch.manager, "update", managerPatch.updateDescriptor);
    managerPatch = null;
}

function installHotCornerIntegration() {
    if (!enabled)
        return;

    const layoutManager = Main.layoutManager;
    const manager = layoutManager && layoutManager.hotCornerManager;

    if (!manager) {
        if (managerRetryId === 0 && managerRetryCount < 50) {
            managerRetryCount++;
            managerRetryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
                managerRetryId = 0;
                if (enabled)
                    installHotCornerIntegration();
                return GLib.SOURCE_REMOVE;
            });
        }
        return;
    }

    if (managerPatch && managerPatch.manager !== manager)
        restoreManagerPatch();

    if (!managerPatch) {
        const originalUpdate = manager.update;
        const updateDescriptor = Object.getOwnPropertyDescriptor(manager, "update");

        if (typeof originalUpdate === "function") {
            manager.update = function () {
                restoreCornerPatches();
                const result = originalUpdate.apply(this, arguments);
                patchCurrentCorners(this);
                return result;
            };

            managerPatch = {
                manager: manager,
                updateDescriptor: updateDescriptor
            };
        }
    }

    patchCurrentCorners(manager);
}

function colorChannels(color) {
    const value = String(color || "rgb(255, 140, 20)").trim();

    if (value[0] === "#") {
        let hex = value.slice(1);
        if (hex.length === 3)
            hex = hex.split("").map(ch => ch + ch).join("");
        if (hex.length === 6) {
            return [
                parseInt(hex.slice(0, 2), 16),
                parseInt(hex.slice(2, 4), 16),
                parseInt(hex.slice(4, 6), 16)
            ];
        }
    }

    const values = value.match(/[0-9]+(?:\.[0-9]+)?/g);
    if (values && values.length >= 3) {
        return [
            Math.max(0, Math.min(255, Number(values[0]))),
            Math.max(0, Math.min(255, Number(values[1]))),
            Math.max(0, Math.min(255, Number(values[2])))
        ];
    }

    return [255, 140, 20];
}

function rgb(color) {
    const channels = colorChannels(color);
    return "rgb(" + channels[0] + ", " + channels[1] + ", " + channels[2] + ")";
}

function shadeRgb(color, factor) {
    const channels = colorChannels(color).map(value => {
        return Math.max(0, Math.min(255, Math.round(value * factor)));
    });
    return "rgb(" + channels[0] + ", " + channels[1] + ", " + channels[2] + ")";
}

function destroyActorSafe(actor) {
    if (!actor)
        return;

    activeActors.delete(actor);
    try {
        if (typeof actor.remove_all_transitions === "function")
            actor.remove_all_transitions();
        actor.destroy();
    } catch (e) {
        // Actor may already have been destroyed during extension shutdown.
    }
}

function opacityByte(percent) {
    const value = Math.max(0, Math.min(100, Number(percent)));
    return Math.round(value * 255 / 100);
}

/*
 * The filled parameter controls whether the circle has an interior.
 * Shockwave and sonar pass false; other pulse effects remain filled.
 */
function circleStyle(color, shade, borderWidth, filled = true) {
    const fill = shadeRgb(color, shade === undefined ? 1 : shade);
    const border = borderWidth > 0
        ? "border: " + borderWidth + "px solid " + rgb(color) + "; "
        : "";
    const background = filled
        ? "background-color: " + fill + "; "
        : "background-color: transparent; ";

    return border + background + "border-radius: 999px;";
}

function spawnShape(x, y, width, height, style, duration, startScale, endScale,
                    opacity, mode, pivotX, pivotY) {
    if (!enabled)
        return null;

    let actor = null;
    try {
        actor = new St.Widget({
            reactive: false,
            can_focus: false,
            track_hover: false,
            opacity: opacityByte(opacity),
            style: style
        });
        actor.set_size(width, height);
        actor.set_position(x, y);
        actor.set_pivot_point(pivotX === undefined ? 0.5 : pivotX,
                              pivotY === undefined ? 0.5 : pivotY);
        actor.set_scale(startScale, startScale);
        Main.uiGroup.add_actor(actor);
        activeActors.add(actor);

        actor.ease({
            opacity: 0,
            scale_x: endScale,
            scale_y: endScale,
            duration: Math.max(120, Math.round(duration)),
            mode: mode || Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: function () {
                destroyActorSafe(actor);
            }
        });
        return actor;
    } catch (e) {
        if (actor)
            destroyActorSafe(actor);
        global.logError("ScaldingCorners: animation actor failed: " + e);
        return null;
    }
}

function spawnMovingSpark(x, y, targetX, targetY, size, color, duration, opacity) {
    if (!enabled)
        return null;

    let actor = null;
    try {
        actor = new St.Widget({
            reactive: false,
            can_focus: false,
            track_hover: false,
            opacity: opacityByte(opacity),
            style: "background-color: " + rgb(color) + "; border-radius: 999px;"
        });
        actor.set_size(size, size);
        actor.set_position(x - size / 2, y - size / 2);
        actor.set_pivot_point(0.5, 0.5);
        actor.set_scale(1.0, 1.0);
        Main.uiGroup.add_actor(actor);
        activeActors.add(actor);

        actor.ease({
            x: targetX - size / 2,
            y: targetY - size / 2,
            opacity: 0,
            scale_x: 0.22,
            scale_y: 0.22,
            duration: Math.max(180, Math.round(duration)),
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: function () {
                destroyActorSafe(actor);
            }
        });
        return actor;
    } catch (e) {
        if (actor)
            destroyActorSafe(actor);
        global.logError("ScaldingCorners: spark actor failed: " + e);
        return null;
    }
}

function scheduleEffect(delay, callback) {
    let sourceId = 0;
    sourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
        pendingSources.delete(sourceId);
        if (enabled)
            callback();
        return GLib.SOURCE_REMOVE;
    });
    pendingSources.add(sourceId);
}

function playCustomAnimation(corner, prefix, config) {
    // Follow Cinnamon's own "animations off" setting.
    if (!Main.animations_enabled)
        return;

    const now = GLib.get_monotonic_time() / 1000;
    if (now - lastAnimationTime[prefix] < 120)
        return;
    lastAnimationTime[prefix] = now;

    const center = getCornerCenter(corner);
    if (!center)
        return;

    const x = center.x;
    const y = center.y;
    const size = config.size;
    const duration = config.duration;
    const color = config.color;
    const opacity = config.opacity;

    switch (config.style) {
        case "shockwave-ring": {
            // Hollow expanding ring.
            const ringStyle = circleStyle(color, 1.0, 2, false);
            spawnShape(x - size / 2, y - size / 2, size, size,
                       ringStyle, duration, 0.10, 1.08, opacity,
                       Clutter.AnimationMode.EASE_OUT_CUBIC);
            break;
        }

        case "triple-sonar": {
            // Three hollow rings, staggered in time.
            const shades = [0.62, 0.88, 1.12];
            for (let i = 0; i < 3; i++) {
                const delay = i * 105;
                scheduleEffect(delay, () => {
                    const ringSize = size * (0.72 + i * 0.12);
                    const ringStyle = circleStyle(color, shades[i], 1, false);
                    spawnShape(x - ringSize / 2, y - ringSize / 2,
                               ringSize, ringSize, ringStyle,
                               Math.max(200, duration - delay),
                               0.12, 1.08, opacity,
                               Clutter.AnimationMode.EASE_OUT_CUBIC);
                });
            }
            break;
        }

        case "macos-bloom": {
            const radius = Math.max(1, Math.round(size / 2));
            const bloomStyle =
                "background-color: " + rgb(color) + "; " +
                "background-gradient-direction: radial; " +
                "background-gradient-start: " + shadeRgb(color, 1.22) + "; " +
                "background-gradient-end: " + shadeRgb(color, 0.58) + "; " +
                "background-gradient-position: " + radius + "px " + radius + "px; " +
                "background-gradient-radius: " + radius + "px; " +
                "background-gradient-stop: " + radius + "px; " +
                "border-radius: 999px;";

            spawnShape(x - size / 2, y - size / 2, size, size,
                       bloomStyle, duration, 0.48, 1.08, opacity,
                       Clutter.AnimationMode.EASE_OUT_CUBIC);
            break;
        }

        case "edge-laser": {
            const isLeft = prefix === "tl" || prefix === "bl";
            const isTop = prefix === "tl" || prefix === "tr";
            const thickness = Math.max(3, Math.round(size * 0.024));
            const lineStyle = "background-color: " + rgb(color) + "; " +
                              "border-radius: 999px;";
            const horizontalX = isLeft ? x : x - size;
            const verticalY = isTop ? y : y - size;
            const verticalX = isLeft ? x : x - thickness;
            const horizontalY = isTop ? y : y - thickness;

            spawnShape(horizontalX, horizontalY, size, thickness,
                       lineStyle, duration, 0.06, 1.0, opacity,
                       Clutter.AnimationMode.EASE_OUT_CUBIC,
                       isLeft ? 0 : 1, 0.5);
            spawnShape(verticalX, verticalY, thickness, size,
                       lineStyle, duration, 0.06, 1.0, opacity,
                       Clutter.AnimationMode.EASE_OUT_CUBIC,
                       0.5, isTop ? 0 : 1);
            break;
        }

        case "plasma-implosion": {
            const plasmaStyle = circleStyle(color, 1.16, 2);
            spawnShape(x - size / 2, y - size / 2, size, size,
               plasmaStyle, duration, 1.10, 0.08,
               opacity * 0.65,
               Clutter.AnimationMode.EASE_IN_CUBIC);
         break;
}

        case "ember-sparks": {
            const angleRanges = {
                tl: [18, 72],
                tr: [108, 162],
                bl: [-72, -18],
                br: [198, 252]
            };
            const range = angleRanges[prefix] || angleRanges.tl;
            const particleCount = 16;
            const travelBase = size * 0.62;

            for (let i = 0; i < particleCount; i++) {
                const fraction = (i + 0.5) / particleCount;
                const angle = (range[0] + (range[1] - range[0]) * fraction) *
                    Math.PI / 180;
                const travel = travelBase * (0.70 + (i % 4) * 0.12);
                const startX = x + Math.cos(angle) * 3;
                const startY = y + Math.sin(angle) * 3;
                const endX = x + Math.cos(angle) * travel;
                const endY = y + Math.sin(angle) * travel;
                const particleSize = 8 + (i % 3) * 2;
                const delay = (i % 4) * 24;

                scheduleEffect(delay, () => {
                    spawnMovingSpark(startX, startY, endX, endY,
                                     particleSize, color,
                                     Math.max(260, duration * 0.82), opacity);
                });
            }
            break;
        }

        case "scalding-burst":
        default: {
            const outer = size;
            const inner = size * 0.56;
            const outerStyle = circleStyle(color, 0.68, 2);
            const innerStyle = circleStyle(color, 1.18, 1);

            spawnShape(x - outer / 2, y - outer / 2, outer, outer,
                       outerStyle, duration, 0.12, 1.08, opacity,
                       Clutter.AnimationMode.EASE_OUT_CUBIC);
            scheduleEffect(65, () => {
                spawnShape(x - inner / 2, y - inner / 2, inner, inner,
                           innerStyle, Math.max(200, duration * 0.78),
                           0.12, 1.05, opacity,
                           Clutter.AnimationMode.EASE_OUT_CUBIC);
            });
            break;
        }
    }
}

function chooseInterval() {
    const last = pointerHistory[pointerHistory.length - 1];
    const previous = pointerHistory[pointerHistory.length - 2];
    if (!last || !previous || (last.x === previous.x && last.y === previous.y))
        return SLOW_INTERVAL_MS;

    const near = patchedCorners.some(patch => {
        const center = getCornerCenter(patch.corner);
        return center &&
            Math.hypot(center.x - last.x, center.y - last.y) < NEAR_CORNER_PX;
    });
    return near ? FAST_INTERVAL_MS : SLOW_INTERVAL_MS;
}

function setSampleInterval(interval) {
    if (pointerTimerId !== 0)
        GLib.source_remove(pointerTimerId);

    pointerInterval = interval;
    pointerTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, interval, () => {
        recordPointerSample();

        const next = chooseInterval();
        if (next === pointerInterval)
            return GLib.SOURCE_CONTINUE;

        pointerTimerId = 0;
        setSampleInterval(next);
        return GLib.SOURCE_REMOVE;
    });
}

function pausePointerSampler() {
    if (pointerTimerId !== 0) {
        GLib.source_remove(pointerTimerId);
        pointerTimerId = 0;
    }
}

function resumePointerSampler() {
    if (!enabled || pointerTimerId !== 0)
        return;

    pointerHistory = [];
    recordPointerSample();
    setSampleInterval(SLOW_INTERVAL_MS);
}

function startPointerSampler() {
    resumePointerSampler();

    idleMonitor = Meta.IdleMonitor.get_core();
    idleWatchId = idleMonitor.add_idle_watch(IDLE_AFTER_MS, () => {
        pausePointerSampler();

        // User-active watches fire once, so add one for each idle period.
        if (activeWatchId === 0) {
            activeWatchId = idleMonitor.add_user_active_watch(() => {
                activeWatchId = 0;
                resumePointerSampler();
            });
        }
    });
}

function stopPointerSampler() {
    pausePointerSampler();

    if (idleWatchId !== 0) {
        idleMonitor.remove_watch(idleWatchId);
        idleWatchId = 0;
    }
    if (activeWatchId !== 0) {
        idleMonitor.remove_watch(activeWatchId);
        activeWatchId = 0;
    }
    idleMonitor = null;
}

function init(metadata) {
    // Settings and runtime hooks are created in enable(), not at import time.
}

function enable() {
    if (enabled)
        return;

    enabled = true;
    managerRetryCount = 0;
    lastAnimationTime = { tl: 0, tr: 0, bl: 0, br: 0 };
    activeActors = new Set();
    pendingSources = new Set();

    settings = new Settings.ExtensionSettings({}, UUID);
    if (!settings.isReady) {
        global.logError("ScaldingCorners: settings could not be initialized.");
        settings = null;
        enabled = false;
        return;
    }

    startPointerSampler();
    installHotCornerIntegration();
}

function disable() {
    if (!enabled && !settings && !managerPatch)
        return;

    enabled = false;

    stopPointerSampler();

    if (managerRetryId > 0) {
        GLib.source_remove(managerRetryId);
        managerRetryId = 0;
    }

    for (let sourceId of Array.from(pendingSources)) {
        try {
            GLib.source_remove(sourceId);
        } catch (e) {
            // Source may already have completed.
        }
    }
    pendingSources.clear();

    restoreCornerPatches();
    restoreManagerPatch();

    for (let actor of Array.from(activeActors))
        destroyActorSafe(actor);
    activeActors.clear();

    pointerHistory = [];

    if (settings) {
        try {
            settings.finalize();
        } catch (e) {
            global.logError("ScaldingCorners: settings cleanup failed: " + e);
        }
        settings = null;
    }
}
