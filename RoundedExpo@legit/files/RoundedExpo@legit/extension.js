/*
 * RoundedExpo@legit
 * Expo draws each workspace as a plain rectangle on top of a themed frame. When the
 * theme rounds that frame, the workspace pokes out past its corners, and CSS can't
 * help: Cinnamon only clips children to rectangles. This masks each workspace with
 * a shader, using the frame's own border-radius.
 */

const Cinnamon = imports.gi.Cinnamon;
const Clutter = imports.gi.Clutter;
const GObject = imports.gi.GObject;
const St = imports.gi.St;
const Main = imports.ui.main;
const ExpoThumbnail = imports.ui.expoThumbnail;

const EFFECT_NAME = "rounded-expo";

// Clutter pads an offscreen texture: the actor starts 2px in, and the texture is
// 3px larger than the actor.
const TEXTURE_OFFSET = 2;
const TEXTURE_PADDING = 3;

const DECLARATIONS = `
uniform vec2 actor_size;
uniform float radius;
uniform float pixel;
`;

// The texture is premultiplied, but GLSLEffect blends as if it weren't.
const CODE = `
vec2 position = cogl_tex_coord_in[0].st * (actor_size + ${TEXTURE_PADDING}.0) - ${TEXTURE_OFFSET}.0;
vec2 corner = abs(position - actor_size * 0.5) - actor_size * 0.5 + radius;
float edge = length(max(corner, 0.0)) + min(max(corner.x, corner.y), 0.0) - radius;
cogl_color_out.rgb /= max(cogl_color_out.a, 0.0001);
cogl_color_out.a *= radius > 0.0 ? clamp(0.5 - edge / pixel, 0.0, 1.0) : 1.0;
`;

let originalInit = null;

const RoundedEffect = GObject.registerClass({
    // A unique name, so the extension can be reloaded
    GTypeName: `RoundedExpoEffect_${Date.now()}`
}, class RoundedEffect extends Cinnamon.GLSLEffect {
    _init(thumbnail) {
        super._init();
        this._thumbnail = thumbnail;
        this._sizeLocation = this.get_uniform_location("actor_size");
        this._radiusLocation = this.get_uniform_location("radius");
        this._pixelLocation = this.get_uniform_location("pixel");
    }

    vfunc_build_pipeline() {
        this.add_glsl_snippet(Cinnamon.SnippetHook.FRAGMENT, DECLARATIONS, CODE, false);
    }

    vfunc_paint_target(...args) {
        this._updateUniforms();
        super.vfunc_paint_target(...args);
    }

    // The mask is applied at the workspace's full size and scaled down with it, so
    // the radius is scaled up to match the frame on screen.
    _updateUniforms() {
        const actor = this.get_actor();
        const frame = this._thumbnail.frame;
        if (!actor || !frame.get_stage())
            return;

        const node = frame.get_theme_node();
        let radius = Math.max(0, node.get_border_radius(St.Corner.TOPLEFT) -
            node.get_border_width(St.Side.TOP));
        let scale = actor.scale_x;

        // Opening and closing Expo zooms a clone of the workspace to or from the
        // full screen, where it has to be square.
        if (Main.expo.animationInProgress) {
            // The closing zoom wraps its clone in a group
            const clone = global.overlay_group.get_children()
                .flatMap(child => [child, ...child.get_children()])
                .find(child => child instanceof Clutter.Clone && child.source === actor);
            if (clone) {
                if (scale < 1)
                    radius *= Math.min(1, Math.max(0, (1 - clone.scale_x) / (1 - scale)));
                scale = clone.scale_x;
            }
        }

        scale = Math.max(scale, 0.01);
        const [width, height] = actor.get_size();
        this.set_uniform_float(this._sizeLocation, 2, [width, height]);
        this.set_uniform_float(this._radiusLocation, 1,
            [Math.min(radius / scale, width / 2, height / 2)]);
        this.set_uniform_float(this._pixelLocation, 1, [1 / scale]);
    }
});

function addEffect(thumbnail) {
    if (!thumbnail.actor.get_effect(EFFECT_NAME))
        thumbnail.actor.add_effect_with_name(EFFECT_NAME, new RoundedEffect(thumbnail));
}

// Expo keeps its thumbnails only while it is open.
function openThumbnails() {
    return Main.expo?._expo?.thumbnails ?? [];
}

function init() {
}

function enable() {
    const prototype = ExpoThumbnail.ExpoWorkspaceThumbnail.prototype;
    originalInit = prototype._init;
    prototype._init = function (...args) {
        originalInit.apply(this, args);
        addEffect(this);
    };
    openThumbnails().forEach(addEffect);
}

function disable() {
    if (originalInit) {
        ExpoThumbnail.ExpoWorkspaceThumbnail.prototype._init = originalInit;
        originalInit = null;
    }
    openThumbnails().forEach(thumbnail =>
        thumbnail.actor.remove_effect_by_name(EFFECT_NAME));
}
