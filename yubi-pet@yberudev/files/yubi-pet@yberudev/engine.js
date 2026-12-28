// The engine behind Yubi and Kaji: drawings, clock, effects and scripts.
//
// What costs CPU is every redraw of the screen (about 3 ms, whether the change is big or small) and creating
// and destroying actors (0.5 to 0.8 ms each). Therefore:
//  - there is ONE clock (Clock): rabbits, effects and scenes move in the same step, at 30 frames/s, and the
//    screen is redrawn once per step. With nothing to do, the clock stops until the next change;
//  - effects (Fx) recycle their actors and are animation strips: a whole explosion is a single drawing;
//  - actors move by translation, which does not force the layout to be recalculated;
//  - if the computer is struggling and the steps run late, purely decorative effects (extra) are skipped.
const Clutter = imports.gi.Clutter;
const Cogl = imports.gi.Cogl;
const Gettext = imports.gettext;
const GLib = imports.gi.GLib;
const St = imports.gi.St;
const Main = imports.ui.main;

const UUID = 'yubi-pet@yberudev';
Gettext.bindtextdomain(UUID, GLib.build_filenamev([GLib.get_user_data_dir(), 'locale']));
const _ = text => Gettext.dgettext(UUID, text);

const SCALE = 3; // screen px per "pixel" of the drawing
const STEP = 33; // ms per step while moving (30 frames/s)
const SLACK = 10; // jobs less than 10 ms apart run together
const LITE_LAG = 14; // average delay (ms) above which decorative effects are skipped

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const rnd = (a, b) => a + Math.random() * (b - a);
const pick = a => a[Math.floor(Math.random() * a.length)];
const nowMs = () => GLib.get_monotonic_time() / 1000;
const oops = e => global.logError(`${UUID}: ${e}\n${e.stack || ''}`);
const until = (t, period) => (Math.floor(t / period) + 1) * period - t; // ms until the next multiple
const EASE = {
    lin: k => k,
    in: k => k * k,
    out: k => 1 - (1 - k) * (1 - k),
    io: k => k * k * (3 - 2 * k),
    back: k => 1 + 2.7 * (k - 1) * (k - 1) * (k - 1) + 1.7 * (k - 1) * (k - 1),
};
const FIXED = {
    // effect colors that do not depend on the form
    W: '#FFFFFF',
    S: '#EFE4D2',
    s: '#B9A78C',
    d: '#6E5C48',
    k: '#2A2030',
    y: '#FFD23E',
    o: '#C8621B',
    c: '#F28C28',
    C: '#FFB25E',
    g: '#5FA83C',
    G: '#8ED05E',
    1: '#F4FCFF',
    2: '#8FD8FF',
    3: '#3C9BF0',
    4: '#1B4F9E',
};

// ---------- drawings ----------
const rgbaCache = new Map();
function rgba(c) {
    // "#RRGGBB[AA]" -> premultiplied RGBA integer
    let v = rgbaCache.get(c);
    if (v === undefined) {
        const n = i => parseInt(c.slice(i, i + 2), 16);
        const a = c.length > 7 ? n(7) : 255;
        const m = i => Math.round((n(i) * a) / 255);
        v = (m(1) | (m(3) << 8) | (m(5) << 16) | (a << 24)) >>> 0;
        rgbaCache.set(c, v);
    }
    return v;
}

// rows of letters -> drawing. pal: letter -> color; letters without a color are transparent
function texture(rows, pal, flip) {
    const h = rows.length;
    const w = rows[0].length;
    const d = new Uint32Array(w * h);
    const lut = {};
    for (const k in pal) if (pal[k]) lut[k] = rgba(pal[k]);
    for (let y = 0, i = 0; y < h; y++) {
        const r = rows[y];
        for (let x = 0; x < w; x++, i++) {
            const v = lut[r[flip ? w - 1 - x : x]];
            if (v !== undefined) d[i] = v;
        }
    }
    const im = St.ImageContent.new_with_preferred_size(w, h);
    im.set_data(new Uint8Array(d.buffer), Cogl.PixelFormat.RGBA_8888_PRE, w, h, w * 4);
    return im;
}

const colorOf = c => Clutter.Color.from_string(c)[1];

// an animation strip; each frame is only created the first time it is shown
class Strip {
    constructor(rows, pal) {
        this.rows = rows;
        this.pal = pal;
        this.n = rows.length;
        this.w = rows[0][0].length;
        this.h = rows[0].length;
        this.t = [];
    }
    at(i) {
        return this.t[i] || (this.t[i] = texture(this.rows[i], this.pal, false));
    }
}

// ---------- clock ----------
class Clock {
    constructor() {
        this.jobs = [];
        this.src = 0;
        this.fast = false;
        this.firing = false;
        this.t = 0;
        this.last = 0;
        this.lag = 0;
    }

    // fn(t) returns how many ms it may sleep. Each step runs them in order: 0 script, 1 rabbits, 2 effects
    add(order, fn) {
        const j = { order, fn, due: Infinity };
        this.jobs.push(j);
        this.jobs.sort((a, b) => a.order - b.order);
        return j;
    }
    remove(j) {
        const i = this.jobs.indexOf(j);
        if (i >= 0) this.jobs.splice(i, 1);
    }

    // wakes this job up in ms, at most
    at(j, ms) {
        j.due = Math.min(j.due, nowMs() + ms);
        if (!this.firing) this.arm(false);
    }
    now() {
        return this.firing ? this.t : nowMs();
    }

    fire() {
        const t = (this.t = nowMs());
        if (this.fast) this.lag += (clamp(t - this.last - STEP, 0, 100) - this.lag) * 0.06;
        this.last = t;
        this.firing = true;
        for (const j of this.jobs.slice()) {
            if (j.due > t + SLACK) continue;
            const T = Math.max(t, j.due);
            j.due = Infinity;
            let ms = 1000;
            try {
                ms = j.fn(T);
            } catch (e) {
                oops(e);
            }
            j.due = Math.min(j.due, T + Math.max(1, ms));
        }
        this.firing = false;
        return this.arm(true);
    }

    arm(inside) {
        let due = Infinity;
        for (const j of this.jobs) if (j.due < due) due = j.due;
        const ms = due - nowMs();
        const fast = ms < STEP * 1.6;
        if (fast && this.fast && this.src) return GLib.SOURCE_CONTINUE;
        if (this.src && !inside) GLib.source_remove(this.src);
        this.src = 0;
        this.fast = fast;
        this.last = nowMs();
        if (due < Infinity)
            this.src = GLib.timeout_add(GLib.PRIORITY_DEFAULT, fast ? STEP : Math.ceil(Math.min(ms, 3600000)), () =>
                this.fire()
            );
        return GLib.SOURCE_REMOVE;
    }

    destroy() {
        if (this.src) GLib.source_remove(this.src);
        this.src = 0;
        this.jobs = [];
    }
}

// ---------- effects ----------
class Fx {
    // scale: how much everything is enlarged. The world is drawn in its own pixels: only the layer that holds it knows
    constructor(clock, strips, scale) {
        this.scale = scale;
        this.clock = clock;
        this.rows = strips;
        this.strips = new Map();
        this.solid = new Map();
        this.layers = new Set();
        this.sig = Main.layoutManager.connect('monitors-changed', () =>
            this.layers.forEach(a => a.set_size(...this.size))
        );
        this.world = this.layer(); // back, rabbits, front and signs
        this.world.set_scale(scale, scale);
        this.back = this.layer();
        this.front = this.layer();
        this.over = this.layer();
        [this.back, this.front, this.over].forEach(a => this.world.add_child(a));
        this.live = [];
        this.fresh = [];
        this.free = { back: [], front: [] };
        this.job = clock.add(2, t => this.step(t));
    }

    get lite() {
        return this.clock.lag > LITE_LAG;
    }
    get size() {
        return [global.screen_width, global.screen_height].map(v => Math.ceil(v / this.scale));
    }

    // Container for actors that move by translation. It must be as big as the screen: with size zero, muffin
    // keeps the old area of the children and stops painting them as soon as they leave it. It only showed on an
    // empty desktop, because a moving window forces a larger redraw anyway
    layer() {
        const [width, height] = this.size;
        const a = new Clutter.Actor({ reactive: false, width, height });
        a.set_flags(Clutter.ActorFlags.NO_LAYOUT);
        this.layers.add(a);
        a.connect('destroy', () => this.layers.delete(a));
        return a;
    }

    // strip with the colors of a form (auraOut, auraIn, q)
    strip(name, f) {
        const key = f ? `${name}${f.auraOut}${f.auraIn}` : name;
        let s = this.strips.get(key);
        if (!s)
            this.strips.set(
                key,
                (s = new Strip(this.rows[name], f ? { ...FIXED, A: f.auraOut, B: f.auraIn, Q: f.q } : FIXED))
            );
        return s;
    }

    // square of a single color (1x1, stretched)
    dot(color) {
        let t = this.solid.get(color);
        if (!t) this.solid.set(color, (t = texture(['x'], { x: color }, false)));
        return t;
    }

    // Shows an effect. x,y = center. Needs `tex` (a drawing) or `strip` (a strip), or `actor` (an outside
    // actor). Optional: w,h (px), z (size of the strip), ms (Infinity = until dropped), delay, loop (ms per
    // frame), to [x,y] and ease, o/s/r [from, to] (opacity, scale, rotation), f(q,k,t) for anything else,
    // every (ms between steps), flip (mirrored), back (behind the rabbits), extra (decorative),
    // keep (with actor: leave it as it is at the end), end()
    add(o) {
        if (o.extra && this.lite) return null;
        const side = o.back ? 'back' : 'front';
        let a = o.actor || this.free[side].pop();
        if (!a) {
            a = new Clutter.Actor({ reactive: false, opacity: 0 });
            a.set_content_scaling_filters(Clutter.ScalingFilter.NEAREST, Clutter.ScalingFilter.NEAREST);
            a.set_pivot_point(0.5, 0.5);
            this[side].add_child(a);
        } else if (!o.actor) this[side].set_child_above_sibling(a, null);
        const z = SCALE * (o.z || 1);
        const t = this.clock.now();
        const q = {
            a,
            side,
            own: !!o.actor,
            keep: o.keep,
            strip: o.strip,
            tex: o.tex,
            w: o.w !== undefined ? o.w : o.strip.w * z,
            h: o.h !== undefined ? o.h : o.strip.h * z,
            x: o.x,
            y: o.y,
            ms: o.ms,
            t0: t + (o.delay || 0),
            loop: o.loop,
            frame: -1,
            f: o.f,
            end: o.end,
            every: o.every || STEP,
            on: false,
            tw: { o: o.o || null, s: o.s || null, r: o.r || null },
            o: o.o ? o.o[0] : 255,
            s: o.s ? o.s[0] : 1,
            r: o.r ? o.r[0] : 0,
            ease: o.ease,
            mv: null,
            dead: false,
            X: NaN,
            Y: NaN,
            O: -1,
            flip: o.flip ? -1 : 1,
            S: o.flip ? NaN : 1,
            R: 0,
        };
        if (o.to) q.mv = { x0: o.x, y0: o.y, x1: o.to[0], y1: o.to[1], t0: q.t0, ms: o.ms, e: EASE[o.ease || 'out'] };
        q.due = q.t0;
        if (!q.own && (a._w !== q.w || a._h !== q.h)) {
            a.set_size(q.w, q.h);
            a._w = q.w;
            a._h = q.h;
        }
        this.fresh.push(q);
        this.clock.at(this.job, q.t0 - t);
        return q;
    }

    // takes an effect somewhere else
    go(q, x, y, ms, ease = 'out') {
        q.mv = { x0: q.x, y0: q.y, x1: x, y1: y, t0: this.clock.now(), ms, e: EASE[ease] };
        q.due = 0;
        this.clock.at(this.job, 1);
    }
    drop(q) {
        if (q) {
            q.dead = true;
            q.due = 0;
            this.clock.at(this.job, 1);
        }
    }

    recycle(q) {
        const a = q.a;
        if (q.keep) return;
        a.opacity = 0;
        if (q.S !== 1) a.set_scale(1, 1);
        if (q.R) a.rotation_angle_z = 0;
        if (!q.own) this.free[q.side].push(a);
    }

    update(q, t) {
        const a = q.a;
        const k = q.ms === Infinity ? 0 : clamp((t - q.t0) / q.ms, 0, 1);
        if (q.dead || k >= 1) {
            this.recycle(q);
            q.dead = true;
            if (q.end) q.end();
            return false;
        }
        const s = q.strip;
        if (s) {
            const i = q.loop ? Math.floor((t - q.t0) / q.loop) % s.n : Math.min(s.n - 1, Math.floor(k * s.n));
            if (i !== q.frame) {
                q.frame = i;
                a.set_content(s.at(i));
            }
        } else if (q.tex && q.tex !== q.shown) {
            q.shown = q.tex;
            a.set_content(q.tex);
        }
        const m = q.mv;
        const tw = q.tw;
        if (m) {
            const j = clamp((t - m.t0) / m.ms, 0, 1);
            const e = m.e(j);
            q.x = m.x0 + (m.x1 - m.x0) * e;
            q.y = m.y0 + (m.y1 - m.y0) * e;
            if (j >= 1) q.mv = null;
        }
        if (tw.o) q.o = tw.o[0] + (tw.o[1] - tw.o[0]) * k;
        if (tw.s) q.s = tw.s[0] + (tw.s[1] - tw.s[0]) * EASE.out(k);
        if (tw.r) q.r = tw.r[0] + (tw.r[1] - tw.r[0]) * k;
        if (q.f) q.f(q, k, t);
        const X = Math.round(q.x - q.w / 2);
        const Y = Math.round(q.y - q.h / 2);
        const O = Math.round(q.o);
        if (X !== q.X || Y !== q.Y) {
            q.X = X;
            q.Y = Y;
            a.set_translation(X, Y, 0);
        }
        if (q.s !== q.S) {
            q.S = q.s;
            a.set_scale(q.s * q.flip, q.s);
        }
        if (q.r !== q.R) {
            q.R = q.r;
            a.rotation_angle_z = q.r;
        }
        if (O !== q.O) {
            q.O = O;
            a.opacity = O;
        }
        q.due = q.every > STEP ? t + until(t, q.every) : t + STEP;
        return true;
    }

    step(t) {
        let next = Infinity;
        if (this.quake) {
            // shake: moves everything at once
            const k = (t - this.quake.t0) / this.quake.ms;
            const p = k < 1 ? this.quake.px * (1 - k) * this.scale : 0;
            this.world.set_translation(Math.round(rnd(-p, p)), Math.round(rnd(-p, p)), 0);
            if (k < 1) next = t + STEP;
            else this.quake = null;
        }
        if (this.fresh.length) {
            this.live.push(...this.fresh);
            this.fresh = [];
        }
        const live = this.live;
        let n = 0;
        for (let i = 0; i < live.length; i++) {
            const q = live[i];
            if (q.due <= t + SLACK && !this.update(q, Math.max(t, q.due))) continue;
            live[n++] = q;
            if (q.due < next) next = q.due;
        }
        live.length = n;
        for (const q of this.fresh) if (q.due < next) next = q.due;
        if (next < Infinity) {
            this.restAt = 0;
            return next - t;
        }
        // no effects for 4 s: drop the spare actors
        if (!this.restAt) {
            this.restAt = t + 4000;
            return 4000;
        }
        if (t < this.restAt) return this.restAt - t;
        ['back', 'front'].forEach(s => {
            while (this.free[s].length > 6) this.free[s].pop().destroy();
        });
        return Infinity;
    }

    shake(px, ms) {
        this.quake = { px, ms, t0: this.clock.now() };
        this.clock.at(this.job, 1);
    }

    // removes the ones that match from the screen right now (without waiting for the next step)
    clear(which) {
        const keep = q => {
            if (!which(q)) return true;
            q.dead = true;
            this.recycle(q);
            return false;
        };
        this.live = this.live.filter(keep);
        this.fresh = this.fresh.filter(keep);
    }

    still() {
        this.quake = null;
        this.world.set_translation(0, 0, 0);
    }

    // forgets the strips already painted (after a fight they will not be needed again any time soon)
    forget() {
        this.strips.clear();
    }

    destroy() {
        this.clock.remove(this.job);
        Main.layoutManager.disconnect(this.sig);
        this.world.destroy();
    }
}

// ---------- scripts ----------
// A scene is a generator function: `yield 300` waits 300 ms and `yield [a, b]` runs two scripts at the
// same time until both are done. Everything advances inside the clock step, without timers.
class Script {
    constructor(gen, t) {
        this.gen = gen;
        this.due = t;
        this.kids = null;
    }

    run(t) {
        // returns true when it is over
        for (;;) {
            if (this.kids) {
                this.kids = this.kids.filter(s => !s.run(t));
                if (this.kids.length) {
                    this.due = Math.min(...this.kids.map(s => s.due));
                    return false;
                }
                this.kids = null;
                this.due = t;
            } else if (this.due > t + SLACK) return false;
            const r = this.gen.next();
            if (r.done) return true;
            if (typeof r.value === 'number') this.due = Math.max(this.due, t - STEP) + r.value;
            else this.kids = r.value.map(g => new Script(g, t));
        }
    }
}

var api = {
    UUID,
    _,
    SCALE,
    STEP,
    clamp,
    rnd,
    pick,
    nowMs,
    oops,
    until,
    EASE,
    texture,
    colorOf,
    Strip,
    Clock,
    Fx,
    Script,
};
