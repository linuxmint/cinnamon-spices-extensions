// Soft shadow for a rounded window, drawn by a separate actor placed under the window
// surface (see ShadowEffect in corner.js). The actor's own content is ignored; the
// shadow is computed from the window's rounded rectangle.
//
// The shadow is a Gaussian blur of the rounded rectangle, computed analytically: the
// blur across x is exact (via erf), and the blur along y is integrated with a few
// samples. Technique from Evan Wallace, "Fast Rounded Rectangle Shadows"
// (https://madebyevan.com/shaders/fast-rounded-rectangle-shadows/).
// Kevin Langman 2026

uniform sampler2D tex;

// Clutter's offscreen texture is padded around the actor (see corner.js, fboGeometry())
uniform float tex_width;
uniform float tex_height;
uniform float tex_offset_x;
uniform float tex_offset_y;

// The window's visible rectangle, in this actor's pixels
uniform float rect_x0;
uniform float rect_y0;
uniform float rect_x1;
uniform float rect_y1;
uniform float radius;
uniform bool corners_top;
uniform bool corners_bottom;

uniform float shadow_size;      // pixels the shadow extends beyond the window edge
uniform float shadow_opacity;   // 0..1 at the window edge
uniform float shadow_offset_y;  // pixels the shadow is moved down
uniform float cutout_inset;     // the no-shadow area is this much smaller than the rect

// Shadow colour
uniform int   shadow_color_mode;  // 0 = black, 1 = single colour, 2 = linear gradient, 3 = rainbow
uniform float color1_r;           // the colour, or the gradient's start (0..1, not premultiplied)
uniform float color1_g;
uniform float color1_b;
uniform float color1_a;
uniform float color2_r;           // the gradient's end
uniform float color2_g;
uniform float color2_b;
uniform float color2_a;
uniform float grad_angle;         // gradient direction, radians (0 = left to right, pi/2 = top to bottom)
uniform float glow;               // 0 = covers what's behind (a shadow), 1 = adds light to it (a glow)
uniform float hue_offset;         // rainbow rotation, in turns (animated for the focused window)

// Fire effect (animated from extension.js for a few seconds, e.g. when a window opens)
uniform float fire_amount;        // 0 = no fire, 1 = full blaze
uniform float fire_time;          // seconds since the fire started (moves the flames)
uniform float fire_height;        // pixels the tallest flames reach above the window
uniform float fire_scale;         // UI scale factor: flame shapes are sized in logical pixels

// Signed distance from p to the edge of a rounded box: < 0 inside, > 0 outside
float rounded_box_sdf(vec2 p, vec2 center, vec2 half_size, float r) {
    vec2 q = abs(p - center) - half_size + r;
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

// Corner radius for a point above (y < 0) or below the box centre
float corner_radius_at(float y) {
    return (y < 0.) ? (corners_top ? radius : 0.) : (corners_bottom ? radius : 0.);
}

// Error function, Abramowitz & Stegun 7.1.27 (max error ~5e-4)
vec2 erf2(vec2 x) {
    vec2 s = sign(x);
    vec2 a = abs(x);
    vec2 t = 1. + (0.278393 + (0.230389 + 0.078108 * (a * a)) * a) * a;
    t *= t;
    return s - s / (t * t);
}

// Fully saturated colour for a hue in 0..1
vec3 hue_to_rgb(float h) {
    return clamp(abs(mod(h * 6. + vec3(0., 4., 2.), 6.) - 3.) - 1., 0., 1.);
}

// The shadow's colour at p (relative to the window centre), not premultiplied
vec4 shadow_color(vec2 p, vec2 half_size) {
    if (shadow_color_mode == 0)
        return vec4(0., 0., 0., 1.);
    vec4 c1 = vec4(color1_r, color1_g, color1_b, color1_a);
    if (shadow_color_mode == 1)
        return c1;
    // Relative to the window's size, so colours spread the same way on any window shape
    vec2 n = p / max(half_size, vec2(1.));
    if (shadow_color_mode == 2) {
        vec2 dir = vec2(cos(grad_angle), sin(grad_angle));
        // Scaled so the window's corners in the gradient direction get exactly the end colours
        float t = clamp(0.5 + 0.5 * dot(n, dir) / (abs(dir.x) + abs(dir.y)), 0., 1.);
        return mix(c1, vec4(color2_r, color2_g, color2_b, color2_a), t);
    }
    // Rainbow: hue goes once around the window, red at the top (before any rotation)
    return vec4(hue_to_rgb(fract(atan(n.x, -n.y) / 6.2831853 + 1. + hue_offset)), 1.);
}

float gaussian(float x, float sigma) {
    return exp(-(x * x) / (2. * sigma * sigma)) / (2.5066283 * sigma);   // sqrt(2*pi) = 2.5066283
}

// Blur across x of one horizontal slice (at height y from the centre) of the rounded box
float slice_blur_x(float x, float y, float sigma, float r, vec2 half_size) {
    float delta = min(half_size.y - r - abs(y), 0.);
    float half_width = half_size.x - r + sqrt(max(0., r * r - delta * delta));
    vec2 integral = 0.5 + 0.5 * erf2((x + vec2(-half_width, half_width)) * (0.7071068 / sigma));
    return integral.y - integral.x;
}

// Coverage (0..1) of the rounded box blurred with a Gaussian of the given sigma.
// p is relative to the box centre.
float rounded_box_shadow(vec2 p, vec2 half_size, float sigma) {
    // Only y offsets within 3 sigma matter, and only inside the box
    float low = p.y - half_size.y;
    float high = p.y + half_size.y;
    float start = clamp(-3. * sigma, low, high);
    float end = clamp(3. * sigma, low, high);
    float dy = (end - start) / 4.;
    float y = start + dy * 0.5;
    float value = 0.;
    for (int i = 0; i < 4; i++) {
        float sy = p.y - y;   // the slice's height relative to the box centre
        value += slice_blur_x(p.x, sy, sigma, corner_radius_at(sy), half_size) * gaussian(y, sigma) * dy;
        y += dy;
    }
    return value;
}

// Pseudo-random 0..1 for a lattice point (Dave Hoskins' hash: no sin(), so it is stable
// on GPUs with low-precision trig)
float hash12(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}

float value_noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3. - 2. * f);
    return mix(mix(hash12(i), hash12(i + vec2(1., 0.)), u.x),
               mix(hash12(i + vec2(0., 1.)), hash12(i + vec2(1., 1.)), u.x), u.y);
}

// Fractal noise, roughly 0..1
float fbm(vec2 p) {
    float v = 0.;
    float a = 0.5;
    for (int i = 0; i < 4; i++) {
        v += a * value_noise(p);
        p = p * 2.03 + vec2(17.1, 9.2);
        a *= 0.5;
    }
    return v / 0.9375;
}

// The fire's colour at pos (not premultiplied). d: signed distance from the window's edge.
// Flames reach furthest above the window, less at the sides and least below it.
vec4 fire_color(vec2 pos, vec2 p, vec2 half_size, float d) {
    vec2 outside = p - clamp(p, -half_size, half_size);
    float len = length(outside);
    float up = (len > 0.) ? -outside.y / len : 0.;          // 1 above the window, -1 below
    float reach_scale = mix(0.3, 1.0, smoothstep(-1., 1., up));

    // The flame pattern has to move the way the flames reach, or they just slide along the
    // edge: up above the window, and outwards (drifting up) at the sides. side: how much this
    // point is beside the window rather than above or below it; the two flows blend at corners.
    // In window-relative pixels, so the flames move with the window.
    float side = (len > 0.) ? abs(outside.x) / len : 0.;
    vec2 np = p / (26. * fire_scale);
    // Sway across the flow direction. The phase must change smoothly around the corners:
    // one that switched between y and x with the angle there would pull the flames into rays.
    float sway = 0.35 * sin(fire_time * 1.7 + (p.x + p.y) / (40. * fire_scale));
    np += vec2(1. - side, side) * sway;
    // Offsets of the noise lookup; the pattern moves the opposite way
    vec2 flow_vertical = vec2(0., 1.);                      // flames rise
    vec2 flow_side = vec2(-sign(p.x), 0.45);                // flames reach outwards and up
    float n = 0.;
    float n2 = 0.;
    if (side < 1.) {
        n  += (1. - side) * fbm(np + flow_vertical * fire_time * 2.2);
        n2 += (1. - side) * fbm(np * 2.3 + vec2(5.2, 0.) + flow_vertical * fire_time * 3.5);
    }
    if (side > 0.) {
        n  += side * fbm(np + vec2(31.7, 0.) + flow_side * fire_time * 2.2);
        n2 += side * fbm(np * 2.3 + vec2(47.3, 0.) + flow_side * fire_time * 3.5);
    }

    // Flames grow in as the fire starts and shrink as it dies down
    float reach = fire_height * reach_scale * (0.25 + 1.1 * n) * sqrt(fire_amount);
    float heat = (1. - max(d, 0.) / max(reach, 1.)) * (0.55 + 0.6 * n2);
    heat = clamp(heat, 0., 1.) * min(1., fire_amount * 1.5);

    // Dark red -> orange -> yellow -> almost white
    vec3 col = clamp(vec3(heat * 2.2, heat * 1.6 - 0.35, heat * 2. - 1.4), 0., 1.);
    return vec4(col, smoothstep(0.02, 0.35, heat));
}

void main(void) {
    vec2 uv = cogl_tex_coord_in[0].xy;
    vec2 pos = uv * vec2(tex_width, tex_height) - vec2(tex_offset_x, tex_offset_y);

    vec2 center = vec2(rect_x0 + rect_x1, rect_y0 + rect_y1) * 0.5;
    vec2 half_size = vec2(rect_x1 - rect_x0, rect_y1 - rect_y0) * 0.5;

    // No shadow under the window itself (it would show through translucent windows)
    vec2 p = pos - center;
    float cr = corner_radius_at(p.y);
    // Cut out a slightly smaller, concentric rounded box, so the shadow continues under
    // the clip's outset band (seamless whether or not the app draws a border line there)
    float dw = rounded_box_sdf(pos, center, half_size - cutout_inset, max(cr - cutout_inset, 0.));
    float window_coverage = clamp(0.5 - dw, 0., 1.);
    bool burning = fire_amount > 0.;
    if (window_coverage >= 1. || (shadow_size <= 0. && !burning)) {
        cogl_color_out = vec4(0.);
        return;
    }

    vec4 result = vec4(0.);
    // The fire takes the shadow's place: the shadow comes back as the fire dies down
    float shadow_strength = 1. - fire_amount;
    if (shadow_size > 0. && shadow_strength > 0.) {
        // shadow_size is how far the shadow visibly reaches: about 2.5 sigma
        float sigma = max(shadow_size / 2.5, 0.5);
        float blur = rounded_box_shadow(p - vec2(0., shadow_offset_y), half_size, sigma);

        // A blurred edge is at 50% coverage, so double it: shadow_opacity is then the
        // strength right at a straight window edge, and corners fall off more, as in a real blur
        vec4 color = shadow_color(p, half_size);
        float a = shadow_opacity * shadow_strength * min(1., 2. * blur) * (1. - window_coverage) * color.a;

        // Premultiplied. Writing less alpha than coverage moves the blend toward additive
        // (DST * (1 - SRC_A) keeps more of what's behind), which reads as a glow rather than
        // a shadow.
        result = vec4(color.rgb * a, a * (1. - glow));
    }

    if (burning) {
        float d = rounded_box_sdf(pos, center, half_size, cr);
        vec4 f = fire_color(pos, p, half_size, d);
        float fa = f.a * (1. - window_coverage);
        // Fire is light: it partly adds to what's behind rather than covering it, so it shows
        // on both dark and light backgrounds. Drawn over what's left of the shadow.
        result = vec4(f.rgb * fa, fa * 0.6) + result * (1. - fa);
    }

    // cogl_color_in carries the actor's paint opacity (e.g. window fade animations)
    cogl_color_out = result * cogl_color_in.a;
}
