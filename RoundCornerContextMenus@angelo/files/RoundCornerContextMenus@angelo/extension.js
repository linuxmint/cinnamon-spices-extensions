// Round Corner Context Menus by Angelo
// Rounds the corners of menu windows in the compositor (Cinnamon 6.8, Wayland and X11)
const Settings = imports.ui.settings;
const GObject = imports.gi.GObject;
const Meta = imports.gi.Meta;
const Cinnamon = imports.gi.Cinnamon;
const St = imports.gi.St;

const UUID = "RoundCornerContextMenus@angelo";
const TYPES = [Meta.WindowType.MENU, Meta.WindowType.DROPDOWN_MENU, Meta.WindowType.POPUP_MENU];

const DECLARATIONS = `
uniform sampler2D tex;
uniform float tw; uniform float th;
uniform float radius; uniform float strength; uniform float exact;
uniform float ml; uniform float mt; uniform float mr; uniform float mb;

float alpha_at(vec2 start, vec2 dir, float i) {
    vec2 at = start + dir * (i + 0.5) + vec2(2.0);
    return texture2D(tex, at / vec2(tw, th)).a;
}

// Only for X11/XWayland menus: width of the shadow margin before the menu body,
// walking from "start" towards "dir" (binary search, at most 7 texture reads).
// 0.6 is above any theme shadow and still catches translucent menus.
float margin(vec2 start, vec2 dir, float len) {
    float lo = 0.0;
    float hi = min(63.0, floor(len * 0.5));
    if (alpha_at(start, dir, hi) <= 0.6)
        return 0.0;
    for (int i = 0; i < 6; i++) {
        float m = floor((lo + hi) * 0.5);
        if (alpha_at(start, dir, m) > 0.6)
            hi = m;
        else
            lo = m + 1.0;
    }
    return hi;
}`;
// Clutter pads the texture: the actor starts 2 pixels in
const CODE = `
vec2 size = vec2(tw - 3.0, th - 3.0);
vec2 p = cogl_tex_coord_in[0].xy * vec2(tw, th) - vec2(2.0);
vec2 lo = vec2(ml, mt);
vec2 hi = size - vec2(mr, mb);
if (exact < 0.5) {
    vec2 mid = floor(size * 0.5);
    lo = vec2(margin(vec2(0.0, mid.y), vec2(1.0, 0.0), size.x),
              margin(vec2(mid.x, 0.0), vec2(0.0, 1.0), size.y));
    hi = size - vec2(margin(vec2(size.x, mid.y), vec2(-1.0, 0.0), size.x),
                     margin(vec2(mid.x, size.y), vec2(0.0, -1.0), size.y));
}
vec2 half_size = (hi - lo) * 0.5;
float r = min(radius, min(half_size.x, half_size.y));
vec2 q = abs(p - lo - half_size) - half_size + r;
float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
float inside = clamp(0.5 - d, 0.0, 1.0);
// Outside the menu: replace the theme shadow and outline with a rounded shadow
float reach = max(min(min(lo.x, lo.y), min(size.x - hi.x, size.y - hi.y)), 1.0);
float fade = clamp(1.0 - d / reach, 0.0, 1.0);
float shadow = strength * fade * fade * cogl_color_in.a;
cogl_color_out = cogl_color_out * inside + vec4(0.0, 0.0, 0.0, shadow * (1.0 - inside));`;

let ext = null;

// Uniform values, read at paint time so the window geometry is never stale
function uniforms(win, surface) {
    const width = surface.width;
    const height = surface.height;
    const values = {
        tw: width + 3, th: height + 3,
        radius: ext.radius * St.ThemeContext.get_for_stage(global.stage).scale_factor,
        strength: ext.shadow / 100,
        exact: 0, ml: 0, mt: 0, mr: 0, mb: 0,
    };
    if (win.get_client_type() === Meta.WindowClientType.WAYLAND) {
        // Wayland apps declare where the menu is inside their surface
        const frame = win.get_frame_rect();
        const buffer = win.get_buffer_rect();
        if (buffer.width > 0 && buffer.height > 0) {
            const kx = width / buffer.width;
            const ky = height / buffer.height;
            values.exact = 1;
            values.ml = Math.max(0, frame.x - buffer.x) * kx;
            values.mt = Math.max(0, frame.y - buffer.y) * ky;
            values.mr = Math.max(0, buffer.x + buffer.width - frame.x - frame.width) * kx;
            values.mb = Math.max(0, buffer.y + buffer.height - frame.y - frame.height) * ky;
        }
    }
    return values;
}

const RoundEffect = GObject.registerClass({
    GTypeName: "RoundMenuEffect_" + Math.floor(Math.random() * 1000000),
}, class RoundEffect extends Cinnamon.GLSLEffect {
    vfunc_build_pipeline() {
        this.add_glsl_snippet(Cinnamon.SnippetHook.FRAGMENT, DECLARATIONS, CODE, false);
    }

    vfunc_paint_target(...params) {
        if (!this.locations) {
            this.locations = new Map();
            this.get_pipeline().set_blend("RGBA = ADD (SRC_COLOR, DST_COLOR * (1-SRC_COLOR[A]))");
        }
        if (ext && this.win) {
            const values = uniforms(this.win, this.get_actor());
            for (const name in values) {
                if (!this.locations.has(name))
                    this.locations.set(name, this.get_uniform_location(name));
                this.set_uniform_float(this.locations.get(name), 1, [values[name]]);
            }
        }
        super.vfunc_paint_target(...params);
    }
});

// Turns the effect on or off according to the radius (0 = untouched menu)
function refresh(data) {
    if (!data.effect)
        return;
    const on = ext.radius > 0;
    data.effect.enabled = on;
    // Muffin's shadow is square (only X11/XWayland menus have one)
    if (data.x11)
        data.actor.shadow_mode = on ? Meta.ShadowMode.FORCED_OFF : data.shadowMode;
    data.effect.queue_repaint();
}

function attach(win) {
    if (!win || !TYPES.includes(win.get_window_type()) || ext.windows.has(win))
        return;
    const actor = win.get_compositor_private();
    if (!actor)
        return;
    const x11 = win.get_client_type() === Meta.WindowClientType.X11;
    const data = { actor, x11, shadowMode: x11 ? actor.shadow_mode : null,
                   surface: null, effect: null, ids: [] };
    ext.windows.set(win, data);

    const connect = (obj, signal, fn) => data.ids.push([obj, obj.connect(signal, fn)]);
    const repaint = () => data.effect && data.effect.queue_repaint();
    // The surface can show up after the window
    const addEffect = () => {
        if (data.surface)
            return;
        const surface = actor.get_children().find(c => c.constructor.name.includes("SurfaceActor"));
        if (!surface)
            return;
        data.surface = surface;
        data.effect = new RoundEffect();
        data.effect.win = win;
        surface.add_effect_with_name("round-menu", data.effect);
        connect(surface, "notify::size", repaint);
        refresh(data);
    };
    connect(actor, "actor-added", addEffect);
    connect(actor, "destroy", () => ext.windows.delete(win));
    connect(win, "size-changed", repaint);
    addEffect();
}

function init(metadata) {}

function enable() {
    ext = { windows: new Map() };
    ext.settings = new Settings.ExtensionSettings(ext, UUID);
    const changed = () => ext.windows.forEach(refresh);
    ext.settings.bind("radius", "radius", changed);
    ext.settings.bind("shadow", "shadow", changed);
    ext.signal = global.display.connect("window-created", (display, win) => attach(win));
    global.get_window_actors().forEach(actor => attach(actor.get_meta_window()));
}

function disable() {
    if (!ext)
        return;
    global.display.disconnect(ext.signal);
    ext.windows.forEach(data => {
        data.ids.forEach(([obj, id]) => obj.disconnect(id));
        if (data.effect) {
            data.surface.remove_effect(data.effect);
            if (data.x11)
                data.actor.shadow_mode = data.shadowMode;
        }
    });
    ext.settings.finalize();
    ext = null;
}
