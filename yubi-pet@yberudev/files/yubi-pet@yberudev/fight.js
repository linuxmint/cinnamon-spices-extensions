// The fight. A deck of moves (none repeats while there are others left), each with its own route across
// the screen, and a finishing move with an anime banner. Each move has a winner (w) and a loser (l), drawn
// at random with an edge for the higher form. Whoever is thrown hits the walls, the floor or the
// top of your windows. Everything runs on the shared clock: see engine.js for what that saves.
const Clutter = imports.gi.Clutter;
const Extension = imports.ui.extension;
const use = f => (Extension.getCurrentExtension ? Extension.getCurrentExtension().imports[f] : require(`./${f}`)).api;
const { _, STEP, clamp, rnd, pick, EASE, colorOf } = use('engine');
const { sign } = use('letters');
const { BALL, CHARGE_MS } = use('rabbit');

const ROUNDS = 6; // moves before the finishing move (fewer, if someone runs out of energy)
const PI2 = Math.PI * 2;
const WORDS = [_('POW!'), _('BAM!'), _('WHACK!'), _('THUD!'), _('SMACK!')];
const FINAL = { yubi: _('GIANT CARROT!'), kaji: _('GIANT ORB!') };
const shuffle = a =>
    a
        .map(v => [Math.random(), v])
        .sort((x, y) => x[0] - y[0])
        .map(v => v[1]);
const nearest = Clutter.ScalingFilter.NEAREST;
const INK = '#1A1016';
const PLATE = { plate: INK, pad: [4, 2] }; // dark background: readable on top of any window

class Fight {
    constructor(duo) {
        this.duo = duo;
        this.a = duo.a;
        this.b = duo.b;
        this.fx = duo.fx;
        const m = (this.m = this.a.mon());
        this.cx = m.x + m.width / 2;
        this.L = m.x + 60;
        this.R = m.x + m.width - 60; // limits for the center of the rabbits
        this.T = m.y + 195;
        this.F = this.a.floorY();
        this.B = this.F - 95; // and for their feet, in the air
        this.box = null;
        this.beams = [];
        this.sound = this.a.kit.sounds.fight(m, duo.asked);
    }

    foe(p) {
        return p === this.a ? this.b : this.a;
    }
    mid(p) {
        return p.y - 33;
    }
    face() {
        this.duo.face();
    }

    // ---------- signs, bars and banners (created once, little by little) ----------
    label(dot, color, look = { shadow: INK }) {
        const l = sign({ dot, scale: this.fx.scale, color, ...look });
        l.opacity = 0;
        l.set_pivot_point(0.5, 0.5);
        this.box.add_child(l);
        return l;
    }

    rect(parent, x, y, w, h, color) {
        const a = new Clutter.Actor({ x, y, width: w, height: h, background_color: colorOf(color) });
        parent.add_child(a);
        return a;
    }

    *build() {
        const m = this.m;
        const W = 260;
        this.box = this.fx.layer();
        this.fx.over.add_child(this.box);
        this.big = this.label(6, '#FFC83D');
        this.pows = [this.label(3, '#2A2030', {}), this.label(3, '#2A2030', {})];
        this.powN = 0;
        yield STEP;
        // bars: they empty towards the center, like in fighting games; the light part shows what was just lost
        this.hud = new Map();
        const sides = this.a.x <= this.b.x ? [this.a, this.b] : [this.b, this.a];
        const y = m.y + 46;
        for (let i = 0; i < 2; i++) {
            const p = sides[i];
            const x = i ? this.cx + 40 : this.cx - 40 - W;
            const h = { side: i ? 1 : -1, v: p.energy / 100 };
            this.rect(this.box, x, y - 6, W, 46, '#1A1016');
            const back = this.rect(this.box, x, y + 26, W, 14, '#1A1016');
            h.chip = this.rect(back, 3, 3, W - 6, 8, '#FFF1DC');
            h.fill = this.rect(back, 3, 3, W - 6, 8, '#7BE05A');
            [h.chip, h.fill].forEach(f => {
                f.set_pivot_point(i ? 0 : 1, 0.5);
                f.scale_x = h.v;
            });
            const frame = this.rect(this.box, i ? x + W + 8 : x - 58, y - 6, 50, 46, '#1A1016');
            const inner = this.rect(frame, 3, 3, 44, 40, p === this.b ? '#39507E' : '#B9682A');
            inner.clip_to_allocation = true;
            h.face = new Clutter.Actor({ x: -8, y: -4, width: p.w, height: p.h });
            h.face.set_content_scaling_filters(nearest, nearest);
            inner.add_child(h.face);
            this.hud.set(p, h);
            const name = this.label(2, p === this.b ? '#8FC7FF' : '#FFC83D', {});
            name.write(p.char.name.toUpperCase());
            name.opacity = 255;
            name.set_position(Math.round(i ? x + W - 8 - name.width : x + 8), y + 3);
            h.combo = this.label(2, '#FFC83D', PLATE);
            this.mood(p, 'stand');
            yield STEP;
        }
        const vs = this.label(3, '#FFFFFF', PLATE);
        vs.write('VS');
        vs.opacity = 255;
        vs.set_position(Math.round(this.cx - vs.width / 2), y);
        this.cuts = new Map();
        for (const p of sides) {
            this.cuts.set(p, this.makeCut(p));
            yield STEP;
        }
    }

    // its face next to the bar
    mood(p, pic) {
        const h = this.hud.get(p);
        h.face.set_content(p.picture(pic, p.form, -h.side));
    }

    drain(p, n) {
        const h = this.hud.get(p);
        const v0 = h.v;
        const chip = h.chip.scale_x;
        p.energy = Math.max(0, p.energy - n);
        const v = (h.v = p.energy / 100);
        const tw = (a, from, ms, delay) =>
            this.fx.add({
                actor: a,
                keep: true,
                tex: null,
                x: 0,
                y: 0,
                w: 0,
                h: 0,
                ms,
                delay,
                f: (q, k) => {
                    a.scale_x = from + (v - from) * EASE.out(k);
                },
                end: () => {
                    a.scale_x = v;
                },
            });
        tw(h.fill, v0, 160, 0);
        tw(h.chip, chip, 260, 420);
        const c = v > 0.5 ? '#7BE05A' : v > 0.2 ? '#FFC83D' : '#E8505B';
        if (c !== h.color) {
            h.color = c;
            h.fill.background_color = colorOf(c);
        }
    }

    // big sign that drops into place
    title(text, y, ms = 900) {
        const l = this.big;
        this.fx.drop(this.titleQ);
        l.write(text);
        this.titleQ = this.fx.add({
            actor: l,
            tex: null,
            x: this.cx,
            y: this.m.y + this.m.height * y,
            w: l.width,
            h: l.height,
            ms,
            f: (q, k, t) => {
                const e = t - q.t0;
                q.s = e < 150 ? 2.4 - 1.4 * EASE.out(e / 150) : 1;
                q.o = e < 100 ? 2.55 * e : Math.min(255, (ms - e) * 1.4);
            },
        });
    }

    // comic-book balloon
    pow(text, x, y) {
        const l = this.pows[this.powN++ % 2];
        const tilt = rnd(-12, 12);
        this.fx.drop(l._q);
        l.write(text);
        x = clamp(x, this.m.x + 90, this.m.x + this.m.width - 90);
        y = clamp(y, this.m.y + 150, this.F - 60);
        const f = (q, k, t) => {
            const e = t - q.t0;
            q.s = e < 120 ? 0.4 + 0.75 * EASE.back(e / 120) : 1.1;
        };
        this.fx.add({
            strip: this.fx.strip('pow'),
            x,
            y,
            z: Math.max(0.85, l.width / 95),
            ms: 430,
            r: [tilt, tilt],
            f,
        });
        l._q = this.fx.add({ actor: l, tex: null, x, y, w: l.width, h: l.height, ms: 430, r: [tilt, tilt], f });
    }

    combo(p, n) {
        const h = this.hud.get(p);
        const l = h.combo;
        this.fx.drop(l._q);
        l.write(_('%d HITS!').format(n));
        this.sound.play('combo', this.cx + h.side * 300, 1, 1, 260);
        const x = this.cx + h.side * (300 - l.width / 2);
        const y = this.m.y + 100;
        l._q = this.fx.add({
            actor: l,
            tex: null,
            x: x + h.side * 40,
            y,
            to: [x, y],
            w: l.width,
            h: l.height,
            ms: 1300,
            f: (q, k, t) => {
                q.x = x + h.side * 40 * Math.max(0, 1 - (t - q.t0) / 140);
                q.o = Math.min(255, (1 - k) * 900);
            },
        });
    }

    // full-width anime banner, with the face of whoever is about to attack
    makeCut(p) {
        const m = this.m;
        const H = 104;
        const box = new Clutter.Actor({
            x: m.x,
            y: m.y,
            width: m.width,
            height: H,
            clip_to_allocation: true,
            visible: false,
        });
        box.set_pivot_point(0.5, 0.5);
        const bg = new Clutter.Actor({ width: Math.ceil(m.width / 4) + 48, height: 26 });
        bg.set_content_scaling_filters(nearest, nearest);
        bg.set_content_repeat(Clutter.ContentRepeat.X_AXIS);
        bg.set_scale(4, 4);
        const face = new Clutter.Actor({ y: -12, width: (p.w / 3) * 7, height: (p.h / 3) * 7 });
        face.set_content_scaling_filters(nearest, nearest);
        this.box.add_child(box);
        box.add_child(bg);
        box.add_child(face);
        const l = this.label(5, '#FFFFFF');
        this.box.remove_child(l);
        box.add_child(l);
        l.opacity = 255;
        return { box, bg, face, l, H };
    }

    cut(p, text, y, ms, pic, from) {
        const c = this.cuts.get(p);
        const m = this.m;
        const S = this.fx.strip('cut', p.colors);
        this.sound.play('banner', this.cx + from * 400, 1, from < 0 ? 1 : 1.12);
        c.l.write(text);
        const lw = c.l.width;
        const lh = c.l.height;
        const fw = c.face.width;
        c.face.set_content(p.picture(pic, p.form, from < 0 ? 1 : -1));
        c.box.set_position(m.x, Math.round(m.y + m.height * y));
        c.box.scale_y = 0;
        c.box.show();
        const fx = from < 0 ? m.width * 0.16 : m.width * 0.84 - fw;
        const lx = from < 0 ? m.width * 0.4 : m.width * 0.6 - lw;
        this.fx.add({
            actor: c.box,
            keep: true,
            tex: null,
            x: 0,
            y: 0,
            w: 0,
            h: 0,
            ms,
            end: () => c.box.hide(),
            f: (q, k, t) => {
                const e = t - q.t0;
                const i = EASE.out(clamp(e / 190, 0, 1));
                const i2 = EASE.out(clamp((e - 90) / 190, 0, 1));
                c.box.scale_y = Math.min(1, e / 90, (ms - e) / 90 + 0.05);
                const fr = Math.floor(e / 66) % S.n;
                if (fr !== c.fr) {
                    c.fr = fr;
                    c.bg.set_content(S.at(fr));
                }
                c.face.translation_x = Math.round(fx + from * (1 - i) * m.width * 0.5 - from * e * 0.03);
                c.l.set_translation(
                    Math.round(lx - from * (1 - i2) * m.width * 0.6 + from * e * 0.03),
                    Math.round((c.H - lh) / 2),
                    0
                );
            },
        });
    }

    // ---------- movement ----------
    // curve to (x, y); bend is the sideways detour, in px
    *fly(p, x, y, ms, o = {}) {
        const x0 = p.x;
        const y0 = p.y;
        const dx = x - x0;
        const dy = y - y0;
        const d = Math.hypot(dx, dy) || 1;
        const b = o.bend || 0;
        const qx = clamp((x0 + x) / 2 - (dy / d) * b, this.L, this.R);
        const qy = clamp((y0 + y) / 2 + (dx / d) * b, this.T - 40, this.F);
        p.pic = o.pic || 'leap';
        p.picMs = 50;
        this.sound.play('whoosh', (x0 + x) / 2, d / ms > 0.9 ? 1.1 : 0.6, clamp(330 / ms, 0.7, 1.5));
        p.path(
            k => {
                const u = 1 - k;
                return [u * u * x0 + 2 * u * k * qx + k * k * x, u * u * y0 + 2 * u * k * qy + k * k * y];
            },
            ms,
            { turn: true, lean: 0.6, trail: true, ghosts: d / ms > 0.9, ...o }
        );
        yield ms;
        p.finish();
        p.picMs = 0;
        p.pic = o.then || 'guard';
    }

    *neutral() {
        // they move apart to opposite sides, along different routes, and size each other up
        const s = Math.random() < 0.5 ? 1 : -1;
        const to = side => [this.cx + side * rnd(170, 430), rnd(this.T + 10, this.B)];
        yield [
            this.fly(this.a, ...to(s), rnd(430, 560), { bend: rnd(-170, 170) }),
            this.fly(this.b, ...to(-s), rnd(430, 560), { bend: rnd(-170, 170) }),
        ];
        this.face();
        this.mood(this.a, 'guard');
        this.mood(this.b, 'guard');
        yield 170;
    }

    warp(p, x, y, dir, tone = [0.94, 1.06]) {
        // teleport
        this.sound.play('zip', x, 1, tone);
        p.vanish();
        p.appear(clamp(x, this.L - 20, this.R + 20), clamp(y, this.T - 20, this.F), dir);
        p.effect('ring', { x: p.x, y: this.mid(p), z: 0.9, ms: 180, extra: true });
    }

    // ---------- hits ----------
    // sound: another sound instead of the punch (null = none)
    impact(p, x, y, n = 1, word, sound) {
        const r = rnd(0, 90);
        if (sound !== null)
            this.sound.play(sound || (n < 3 && this.foe(p).pic === 'block' ? 'block' : `punch${n}`), x, 1, [0.9, 1.14]);
        p.effect('hit', { x, y, z: [0, 1.05, 1.6, 2.2][n], ms: 110 + 55 * n, r: [r, r] });
        if (n > 1) p.effect('ring', { x, y, z: n * 1.1, ms: 270 });
        if (n > 2) {
            p.effect('boom', { x, y, z: 1.35, ms: 380, delay: 33 });
            this.fx.shake(7, 250);
        }
        if (word) this.pow(word, x + rnd(-20, 20), y - 74);
    }

    // w hits l: poses, a star at the point of contact and the swoosh of the movement
    strike(w, l, pic, n = 1, word, sound) {
        w.dir = l.x >= w.x ? 1 : -1;
        l.dir = -w.dir;
        w.pic = pic;
        l.pic = 'hurt';
        this.impact(w, (w.x + l.x) / 2 + w.dir * 8, (this.mid(w) + this.mid(l)) / 2, n, word, sound);
        w.effect('slash', { x: w.x + w.dir * 26, y: this.mid(w), z: 0.9, ms: 130, flip: w.dir < 0, extra: true });
    }

    damage(l, w, big = 1) {
        this.drain(l, rnd(12, 17) * big);
        this.drain(w, rnd(3, 6));
        this.mood(l, 'hurt');
        this.mood(w, 'happy');
    }

    // where someone going this way lands: a window along the way, or the floor
    below(p, ax, ay) {
        let y = this.F;
        for (const q of p.platforms()) {
            const x = p.x + (ax * (q.r.y - p.y)) / ay;
            if (q.r.y > p.y + 40 && q.r.y < y && q.r.y > this.T && p.holds(q, x)) y = q.r.y;
        }
        return y;
    }

    // thrown in a direction: spins until it hits something
    *launch(p, ax, ay) {
        const d = Math.hypot(ax, ay) || 1;
        ax /= d;
        ay /= d;
        const kx = Math.abs(ax) > 0.08 ? ((ax > 0 ? this.R + 34 : this.L - 34) - p.x) / ax : Infinity;
        const ky = ay > 0.08 ? (this.below(p, ax, ay) - p.y) / ay : ay < -0.08 ? (this.T - 30 - p.y) / ay : Infinity;
        const k = Math.max(20, Math.min(kx, ky));
        const x0 = p.x;
        const y0 = p.y;
        const ms = clamp(k / 1.45, 130, 480);
        p.pic = 'hurt';
        if (ms > 170) this.sound.play('launch', x0 + (ax * k) / 2, 1, 420 / ms);
        p.path(u => [x0 + ax * k * u, y0 + ay * k * u], ms, {
            ease: 'lin',
            spin: (ax >= 0 ? 1 : -1) * (ms > 250 ? 720 : 360),
            ghosts: true,
            trail: true,
        });
        yield ms;
        p.finish();
        if (ky <= kx && ay > 0) yield* this.slam(p);
        else if (kx < ky) yield* this.wall(p, ax > 0 ? 1 : -1);
        else yield 60;
    }

    // flattened on the floor (or on a window), with dust, cracks and little stars
    *slam(p) {
        const { x, y } = p;
        const D = this.fx.strip('floor');
        p.pic = 'sleep1';
        this.sound.play('slam', x, 1, [0.92, 1.08]);
        this.fx.add({
            strip: this.fx.strip('crack'),
            x,
            y: y - 9,
            z: 1.3,
            ms: 1700,
            back: true,
            every: 99,
            f: (q, k) => {
                q.o = Math.min(255, (1 - k) * 700);
            },
        });
        this.fx.add({ strip: D, x, y: y - 48, z: 1.35, ms: 520 });
        this.foe(p).effect('ring', { x, y: y - 20, z: 2.4, ms: 300 });
        this.fx.shake(9, 320);
        this.pow(_('SLAM!'), x, y - 110);
        yield 380;
        p.pic = 'dizzy';
        this.stars(p, 560);
        yield 560;
    }

    // splattered against the side of the screen; slides down and recovers
    *wall(p, side) {
        const f = this.foe(p);
        const y0 = p.y;
        p.dir = -side;
        p.pic = 'hurt';
        f.effect('sonic', { x: p.x + side * 22, y: this.mid(p), z: 1.7, ms: 280 });
        this.impact(f, p.x + side * 22, this.mid(p), 2, undefined, 'wall');
        this.fx.shake(8, 260);
        this.pow(_('CRASH!'), p.x - side * 60, this.mid(p) - 70);
        p.shaking = 3;
        yield 160;
        p.shaking = 0;
        const y1 = Math.min(this.F, y0 + 80);
        const x = p.x;
        p.path(k => [x, y0 + (y1 - y0) * k], 240, { ease: 'in' });
        yield 240;
        p.finish();
    }

    stars(p, ms) {
        for (let i = 0; i < 3; i++)
            this.fx.add({
                strip: this.fx.strip('star'),
                x: p.x,
                y: p.y - 60,
                loop: 132,
                ms,
                every: 66,
                f: (q, k, t) => {
                    const a = t / 150 + (i * PI2) / 3;
                    q.x = p.x + Math.cos(a) * 26;
                    q.y = p.y - 56 + Math.sin(a) * 8;
                },
            });
    }

    // gets up and returns to the air curled into a ball
    *recover(p) {
        yield* this.fly(p, clamp(p.x + rnd(-160, 160), this.L + 60, this.R - 60), rnd(this.T + 30, this.B), 420, {
            pic: BALL,
            lean: 0,
            bend: pick([-1, 1]) * 90,
        });
    }

    *after(gen, p) {
        yield* gen;
        yield* this.recover(p);
    }

    // ---------- moves ----------
    // they trade punches while circling each other across the screen
    *flurry(w, l) {
        const mx = rnd(this.L + 180, this.R - 180);
        const my = rnd(this.T + 40, this.B - 20);
        const s = w.x < l.x ? -1 : 1;
        yield [
            this.fly(w, mx + s * 28, my, 290, { ease: 'in', bend: 120 }),
            this.fly(l, mx - s * 28, my, 290, { ease: 'in', bend: 120 }),
        ];
        this.face();
        this.impact(w, mx, my - 33, 2);
        yield 60;
        const ex = mx > this.cx ? rnd(this.L + 120, this.cx - 60) : rnd(this.cx + 60, this.R - 120);
        const ey = rnd(this.T + 40, this.B - 10);
        const n = 11;
        const ms = n * 135;
        const at = k => [mx + (ex - mx) * k, my + (ey - my) * k - 70 * Math.sin(k * Math.PI)];
        const turn = pick([-1, 1]) * rnd(1, 1.6) * PI2;
        const a0 = s < 0 ? Math.PI : 0;
        const orbit = off => k => {
            const [x, y] = at(k);
            const a = a0 + off + turn * k;
            return [x + 31 * Math.cos(a), clamp(y + 24 * Math.sin(a), this.T - 30, this.F)];
        };
        w.path(orbit(0), ms, { ease: 'lin' });
        l.path(orbit(Math.PI), ms, { ease: 'lin' });
        for (let i = 0; i < n; i++) {
            const h = i % 3 === 1 ? l : w;
            const d = this.foe(h);
            this.face();
            h.pic = ['punch', 'kick', 'upper'][i % 3];
            d.pic = Math.random() < 0.6 ? 'block' : 'hurt';
            const [x, y] = at((i + 0.3) / n);
            this.impact(h, x + rnd(-10, 10), y - 33 + rnd(-16, 16), 1);
            if (i % 2)
                h.effect('slash', {
                    x: h.x + h.dir * 24,
                    y: this.mid(h),
                    z: 0.9,
                    ms: 120,
                    flip: h.dir < 0,
                    extra: true,
                });
            yield 135;
        }
        w.finish();
        l.finish();
        this.combo(w, n);
        this.strike(w, l, 'kick', 3, pick(WORDS));
        this.damage(l, w);
        yield 90;
        yield [
            this.after(this.launch(l, w.dir, rnd(-0.35, 0.5)), l),
            this.fly(w, clamp(w.x - w.dir * 90, this.L, this.R), w.y - 20, 380, { turn: false, lean: 0, trail: false }),
        ];
    }

    // so fast that only the clashes can be seen
    *lightning(w, l) {
        w.pic = l.pic = 'guard';
        w.say(pick([_('Can you see me?'), _('Fast!')]), 700);
        yield 420;
        let px = (w.x + l.x) / 2;
        let py = (this.mid(w) + this.mid(l)) / 2;
        w.vanish();
        l.vanish();
        this.sound.play('zip', px);
        const n = 9;
        for (let i = 0; i < n; i++) {
            let x;
            let y;
            do {
                x = rnd(this.L + 30, this.R - 30);
                y = rnd(this.T - 30, this.B);
            } while (Math.hypot(x - px, y - py) < 260);
            const p = i % 2 ? w : l;
            const a = (Math.atan2(y - py, x - px) * 180) / Math.PI;
            p.effect('lines', {
                x: (x + px) / 2,
                y: (y + py) / 2,
                w: Math.hypot(x - px, y - py),
                h: 40,
                ms: 130,
                r: [a, a],
                back: true,
            });
            this.sound.play('swish', (x + px) / 2, 0.9, 1.4);
            yield 66;
            this.impact(p, x, y, i % 3 === 2 ? 2 : 1);
            if (i % 3 === 2) {
                // a glimpse of both, frozen mid-blow
                p.appear(x - 26, y + 33, 1);
                this.foe(p).appear(x + 26, y + 33, -1);
                p.pic = pick(['punch', 'kick']);
                this.foe(p).pic = 'block';
                yield 150;
                p.body(false);
                this.foe(p).body(false);
            } else yield 66;
            px = x;
            py = y;
        }
        this.combo(w, n);
        const x = clamp(px, this.L + 120, this.R - 120);
        const y = Math.min(py + 33, this.B - 60);
        l.appear(x, y, -1);
        w.appear(x - 18, y - 52, 1);
        this.strike(w, l, 'kick', 3, pick(WORDS));
        this.damage(l, w);
        yield 100;
        yield [
            this.after(this.launch(l, rnd(-0.3, 0.3), 1), l),
            this.fly(w, x + rnd(-120, 120), this.T + 20, 420, { turn: false, lean: 0, trail: false }),
        ];
    }

    // tug of war with energy beams
    *clash(w, l, final) {
        const y = rnd(this.T + 60, this.B - 10);
        const s = w.x < l.x ? -1 : 1;
        const xw = s < 0 ? this.L + 30 : this.R - 30;
        const xl = s < 0 ? this.R - 30 : this.L + 30;
        yield [this.fly(w, xw, y, 460, { bend: rnd(-140, 140) }), this.fly(l, xl, y, 460, { bend: rnd(-140, 140) })];
        this.face();
        w.pic = l.pic = 'power';
        w.shaking = l.shaking = 1;
        for (const p of [w, l]) p.effect('suck', { x: p.x, y: this.mid(p), z: 1.6, ms: 620, loop: 50 });
        this.sound.play('charge', this.cx, 1, 1100 / 620);
        yield 620;
        w.say(w.char.shotLine, 900);
        l.say(l.char.shotLine, 900);
        w.pic = l.pic = 'shoot';
        w.shaking = l.shaking = 2;
        const hy = y - 28;
        const hw = xw - s * 34;
        const hl = xl + s * 34;
        const half = Math.abs(hw - hl) / 2;
        const mx = (hw + hl) / 2;
        const t0 = this.duo.clock.now();
        const T = final ? 1700 : 1250;
        this.meet = t => {
            const e = t - t0;
            if (e < 170) return null;
            if (e < T) {
                const k = e / T;
                return mx + half * 0.42 * (0.65 * Math.sin(k * 10) + 0.35 * Math.sin(k * 23 + 1));
            }
            return this.meetEnd + (hl - this.meetEnd) * EASE.in(clamp((e - T) / 230, 0, 1));
        };
        this.beam(w, hw, hy, mx, t0);
        this.beam(l, hl, hy, mx, t0);
        this.sound.loop('beam', this.cx);
        yield 170;
        for (let e = 170, i = 0; e < T; e += 120, i++) {
            const x = this.meet(this.duo.clock.now());
            this.meetEnd = x;
            this.impact(i % 2 ? w : l, x, hy + rnd(-14, 14), i % 4 === 3 ? 2 : 1, undefined, 'spark');
            yield 120;
        }
        this.meetEnd = this.meet(t0 + T - 1);
        this.fat = w;
        yield 240;
        this.unbeam();
        w.shaking = l.shaking = 0;
        w.pic = 'win';
        this.sound.play('explode', l.x);
        w.flash(w.colors.auraOut, 90);
        w.burst(w.form, l.x, this.mid(l), 1.5);
        this.fx.shake(10, 380);
        this.pow(pick([_('BOOM!'), _('KABOOM!')]), l.x + s * 90, this.mid(l) - 80);
        l.pic = 'hurt';
        this.damage(l, w, 1.2);
        yield 100;
        if (final) yield* this.launch(l, -s * 0.5, 1);
        else yield* this.after(this.launch(l, -s, -0.1), l);
    }

    beam(p, x0, y0, mx, t0) {
        const dir = Math.sign(mx - x0);
        const body = new Clutter.Actor({ width: 1, height: 16 });
        body.set_content_scaling_filters(nearest, nearest);
        body.set_content_repeat(Clutter.ContentRepeat.X_AXIS);
        body.set_pivot_point(0, 0);
        this.fx.front.add_child(body);
        const tipX = t => {
            const m = this.meet(t);
            return m === null ? x0 + (mx - x0) * clamp((t - t0) / 170, 0, 1) : m;
        };
        const beam = this.fx.add({
            actor: body,
            strip: this.fx.strip('beam', p.colors),
            w: 0,
            h: 0,
            x: x0,
            y: y0,
            ms: Infinity,
            loop: 45,
            f: (q, k, t) => {
                const x1 = tipX(t) - dir * 14;
                const z = this.fat === p ? 4.6 : 3 + 0.3 * Math.sin(t / 40);
                const w = Math.max(1, Math.round(Math.abs(x1 - x0) / z));
                if (w !== q.len) {
                    q.len = w;
                    body.width = w;
                }
                q.s = z;
                q.x = Math.min(x0, x1);
                q.y = y0 - 8 * z;
            },
        });
        const tip = p.effect('head', {
            x: x0,
            y: y0,
            ms: Infinity,
            loop: 45,
            f: (q, k, t) => {
                q.x = tipX(t) - dir * 16;
                q.s = this.fat === p ? 1.7 : 1;
            },
        });
        const hand = p.effect('head', { x: x0, y: y0, z: 0.6, ms: Infinity, loop: 45 });
        this.beams.push({ body, qs: [beam, tip, hand] });
    }

    unbeam() {
        for (const b of this.beams) {
            this.fx.clear(q => b.qs.includes(q));
            b.body.destroy();
        }
        if (this.beams.length) this.sound.unloop('beam');
        this.beams = [];
        this.fat = null;
    }

    // ninja clones around Yubi, attacking from every side
    *clones(w) {
        const y = this.a;
        const k = this.b;
        const n = 6;
        yield [
            this.fly(y, this.cx + rnd(-120, 120), rnd(this.T + 90, this.B - 40), 380, { bend: 90 }),
            this.fly(k, clamp(y.x + pick([-1, 1]) * 260, this.L, this.R), this.T + 40, 380),
        ];
        this.face();
        k.pic = 'raise';
        k.say(_('Ninja Clones!'), 1100);
        yield 260;
        const cx = y.x;
        const cy = this.mid(y);
        const t0 = this.duo.clock.now();
        const ring = i => t => {
            const a = (i / n) * PI2 + (t - t0) / 620;
            return [cx + Math.cos(a) * 168, cy + Math.sin(a) * 92, a];
        };
        const list = [];
        for (let i = 0; i < n; i++) {
            const at = ring(i);
            const x0 = k.x;
            const y0 = this.mid(k);
            const tex = [k.picture('guard', k.form, 1), k.picture('guard', k.form, -1)];
            list.push(
                this.fx.add({
                    tex: tex[0],
                    w: k.w,
                    h: k.h,
                    x: x0,
                    y: y0,
                    ms: Infinity,
                    f: (q, j, t) => {
                        if (q.charge) return;
                        const [x, yy] = at(t);
                        const u = EASE.out(clamp((t - q.t0) / 300, 0, 1));
                        q.x = x0 + (x - x0) * u;
                        q.y = y0 + (yy - y0) * u;
                        q.tex = tex[q.x < cx ? 0 : 1];
                    },
                })
            );
        }
        k.smoke(k.x, this.mid(k), 1.2);
        k.body(false);
        this.sound.play('poof', k.x, 1.4, 0.8);
        y.pic = 'guard';
        yield 700;
        y.say(pick([_('Which one is real?'), _('So many Kajis!')]), 900);
        const pop = q => {
            q.dead = true;
            k.smoke(q.x, q.y);
            this.sound.play('poof', q.x, 1, [0.9, 1.2], 40);
        };
        for (let i = 0; i < (w === y ? 3 : 5); i++) {
            const q = list.pop();
            const side = q.x < cx ? -1 : 1;
            q.charge = true;
            q.tex = k.picture('punch', k.form, -side);
            this.fx.go(q, cx + side * 34, cy, 130, 'in');
            y.dir = side;
            yield 130;
            y.pic = pick(['punch', 'kick', 'upper']);
            this.impact(y, cx + side * 30, cy, 1);
            pop(q);
            yield 100;
            y.pic = 'guard';
        }
        if (w === y) {
            // ear hurricane: sweeps away the rest and catches the real one
            y.say(_('Ear hurricane!'), 1000);
            y.pic = BALL;
            y.picMs = 40;
            this.sound.play('whirl', cx, 1.1);
            y.effect('twist', { x: cx, y: cy - 20, z: 1.5, ms: 760, loop: 50 });
            y.effect('ring', { x: cx, y: cy, z: 3, ms: 500 });
            yield 180;
            for (const q of list) {
                pop(q);
                this.impact(y, q.x, q.y, 1);
                yield 80;
            }
            const s = pick([-1, 1]);
            k.appear(cx + s * 110, y.y, -s);
            k.pic = 'hurt';
            yield 90;
            y.picMs = 0;
            this.strike(y, k, 'kick', 3, pick(WORDS));
            this.damage(k, y);
            yield 80;
            yield* this.after(this.launch(k, s, -0.25), k);
        } else {
            // the real one drops from above with the orb
            list.forEach(pop);
            k.appear(cx, this.T - 40, y.dir);
            k.pic = 'raise';
            const orb = this.fx.add({
                strip: this.fx.strip('orb'),
                x: cx,
                y: k.y - 80,
                z: 1.2,
                ms: Infinity,
                loop: 40,
                f: q => {
                    q.x = k.x;
                    q.y = k.pic === 'raise' ? k.y - 78 : k.y + 4;
                },
            });
            y.pic = 'look';
            this.sound.play('zip', cx, 1, 1.2);
            yield 200;
            k.say(k.char.shotLine, 900);
            k.pic = 'fall';
            this.sound.play('launch', cx, 1, 1.9);
            k.path(u => [cx, this.T - 40 + (y.y - 62 - this.T + 40) * u], 190, { ease: 'in', ghosts: true });
            yield 190;
            k.finish();
            this.fx.drop(orb);
            this.impact(k, cx, cy - 14, 3, _('BOOM!'), 'explode');
            this.damage(y, k);
            yield 80;
            yield [
                this.after(this.launch(y, 0, 1), y),
                this.fly(k, cx + 130, this.T + 30, 420, { turn: false, trail: false, lean: 0 }),
            ];
        }
    }

    // chained teleports: kicked up, sideways and down
    *chain(w, l) {
        const s = l.x < this.cx ? 1 : -1;
        this.warp(w, l.x - s * 36, l.y, s);
        l.pic = 'look';
        yield 130;
        this.strike(w, l, 'upper', 2);
        let n = 1;
        yield 66;
        yield* this.toss(l, l.x + s * 60, this.T - 10, 240);
        const hops = 3;
        for (let i = 0; i < hops; i++) {
            const d = i % 2 ? -s : s;
            this.warp(w, l.x - d * 36, l.y, d, 1.1 + 0.12 * i);
            yield 50;
            this.strike(w, l, pick(['kick', 'punch']), 2);
            n++;
            yield 50;
            yield* this.toss(
                l,
                clamp(l.x + d * rnd(300, 430), this.L, this.R),
                clamp(l.y + rnd(20, 90), this.T, this.B),
                230
            );
        }
        this.warp(w, l.x, l.y - 62, w.dir, 1.5);
        w.pic = 'raise';
        yield 110;
        this.combo(w, n + 1);
        this.strike(w, l, 'punch', 3, pick(WORDS));
        this.damage(l, w, 1.1);
        yield 110;
        yield* this.after(this.launch(l, rnd(-0.15, 0.15), 1), l);
    }

    *toss(p, x, y, ms) {
        const x0 = p.x;
        const y0 = p.y;
        p.pic = 'hurt';
        this.sound.play('launch', (x0 + x) / 2, 0.8, 420 / ms);
        p.path(k => [x0 + (x - x0) * k, y0 + (y - y0) * k], ms, {
            ease: 'out',
            spin: 360 * Math.sign(x - x0 || 1),
            ghosts: true,
            trail: true,
        });
        yield ms;
        p.finish();
    }

    // chase all over the screen, with shots along the way
    *chase(w, l) {
        l.say(pick([_("You can't catch me!"), _('See ya!')]), 900);
        w.say(_('Come back here!'), 900);
        const A = (this.R - this.L) / 2 - 10;
        const cy = (this.T + this.B) / 2;
        const H = (this.B - this.T) / 2;
        const ms = 3000;
        const lag = 0.085;
        const p1 = Math.asin(clamp((l.x - this.cx) / A, -1, 1));
        const p2 = Math.asin(clamp((l.y - cy) / H, -1, 1));
        const f1 = pick([1.15, -1.15]);
        const f2 = pick([2.4, -2.4]);
        const P = k => [
            this.cx + A * Math.sin(p1 + f1 * PI2 * Math.max(0, k)),
            cy + H * Math.sin(p2 + f2 * PI2 * Math.max(0, k)),
        ];
        const x0 = w.x;
        const y0 = w.y;
        l.pic = w.pic = 'leap';
        const o = { ease: 'lin', turn: true, lean: 0.6, trail: true, ghosts: true };
        l.path(P, ms, o);
        w.path(
            k => {
                const u = EASE.io(clamp(k / 0.16, 0, 1));
                const [x, y] = P(k - lag);
                return [x0 + (x - x0) * u, y0 + (y - y0) * u];
            },
            ms,
            o
        );
        yield 480;
        for (let i = 0; i < 5; i++) {
            const k = (480 + i * 440 + 250) / ms;
            const [x, y] = P(k + 0.02);
            const dx = rnd(-46, 46);
            const dy = rnd(-40, 40);
            w.pic = 'shoot';
            this.bolt(w, x + dx, y - 33 + dy, 250);
            this.sound.play('whoosh', x, 0.8, [0.8, 1.2], 150);
            yield 130;
            w.pic = 'leap';
            yield 310;
        }
        yield Math.max(1, ms - 480 - 5 * 440 - 130);
        l.finish();
        const d = l.dir;
        w.finish();
        this.warp(w, l.x + d * 40, l.y, -d);
        l.pic = 'look';
        yield 120; // appears right in front
        this.strike(w, l, 'kick', 3, pick(WORDS));
        this.damage(l, w);
        yield 90;
        yield* this.after(this.launch(l, -d, rnd(-0.2, 0.5)), l);
    }

    // the attacker misses everything; in the end she shows up behind him, and he leaves a log in his place
    *dodge(w, l) {
        let s = w.x < l.x ? -1 : 1; // which side of the attacker the dodger is on
        const x0 = clamp((w.x + l.x) / 2, this.L + 200, this.R - 200);
        const y0 = rnd(this.T + 70, this.B - 30);
        yield [
            this.fly(w, x0 + s * 24, y0, 330, { bend: 90 }),
            this.fly(l, x0 - s * 24, y0, 330, { bend: -90, ease: 'in' }),
        ];
        w.say(pick([_('Missed!'), _('Too slow!')]), 1300);
        for (let i = 0; i < 6; i++) {
            this.face();
            l.pic = ['punch', 'kick', 'upper'][i % 3];
            l.effect('slash', { x: l.x + l.dir * 26, y: this.mid(l), z: 0.9, ms: 130, flip: l.dir < 0 });
            this.sound.play('swish', l.x, 1.5, [0.85, 1.25]);
            // jumps to the other side, over or under
            const tx = clamp(l.x - s * rnd(48, 74), this.L, this.R);
            const ty = clamp(l.y + rnd(-58, 58), this.T, this.B);
            const over = pick([-1, 1]) * 62;
            const wx = w.x;
            const wy = w.y;
            const lx = l.x;
            const ly = l.y;
            w.pic = pick(['look', 'leap', 'crouch']);
            w.path(k => [wx + (tx - wx) * k, wy + (ty - wy) * k + over * 4 * k * (1 - k)], 130, {
                ease: 'lin',
                ghosts: true,
            });
            yield 130;
            w.finish();
            s = -s;
            l.path(k => [lx + (tx - s * 46 - lx) * k, ly + (ty - ly) * k], 95, { ease: 'out', turn: true });
            yield 95;
            l.finish();
        }
        this.face();
        if (w === this.b) {
            this.strike(l, w, 'kick', 2, _('BONK!'), 'knock');
            yield 60;
            const { x, y } = w;
            const my = this.mid(w);
            const fy = this.F - 27;
            const dx = l.dir * 90; // it was a log!
            w.smoke(x, my, 1.3);
            w.body(false);
            this.sound.play('poof', x, 1.4);
            this.fx.add({
                strip: this.fx.strip('log'),
                x,
                y: my,
                ms: 1100,
                f: (q, k) => {
                    const u = Math.min(1, k * 1.7);
                    q.x = x + dx * u;
                    q.y = my - 70 * u + (fy - my + 70) * u * u;
                    q.r = u * 400 * l.dir;
                    q.o = Math.min(255, (1 - k) * 900);
                },
            });
            l.pic = 'look';
            l.say(_('A log?!'), 900);
            yield 620;
            w.appear(l.x - l.dir * 40, y, l.dir);
            w.smoke(w.x, this.mid(w));
            w.say(_('Substitution!'), 900);
            this.sound.play('poof', w.x, 1.4, 1.2);
        } else {
            this.warp(w, l.x - l.dir * 40, l.y, l.dir);
            w.say(_('Instinct!'), 800);
            l.pic = 'look';
        }
        w.pic = 'raise';
        yield 170;
        this.strike(w, l, 'kick', 3, pick(WORDS));
        this.damage(l, w);
        yield 90;
        yield* this.after(this.launch(l, w.dir, rnd(-0.3, 0.5)), l);
    }

    // three crossings at the speed of light; they stop back to back... and one of them falls
    *duel(w, l) {
        const y = rnd(this.T + 80, this.B - 20);
        const D = rnd(300, 430);
        let s = w.x < l.x ? -1 : 1;
        yield [this.fly(w, this.cx + s * D, y, 420, { bend: 90 }), this.fly(l, this.cx - s * D, y, 420, { bend: 90 })];
        this.face();
        yield 260;
        for (let i = 0; i < 3; i++) {
            const e = i < 2 ? rnd(-55, 55) : 0;
            const o = { ease: 'lin', pic: i % 2 ? 'kick' : 'punch', lean: 0, bend: e, then: 'guard', ghosts: true };
            for (const p of [w, l])
                p.effect('lines', { x: this.cx, y: y - 33, w: 2 * D, h: 44, ms: 220, back: true, extra: true });
            this.sound.play('slash', this.cx, 1.2, 1 + 0.08 * i);
            const clash = function* (f) {
                yield 105;
                f.impact(i % 2 ? l : w, f.cx, y - 33, i < 2 ? 2 : 3);
            };
            yield [this.fly(w, this.cx - s * D, y, 230, o), this.fly(l, this.cx + s * D, y, 230, o), clash(this)];
            s = -s;
            if (i < 2) {
                this.face();
                yield 130;
            }
        }
        yield 650; // silence
        w.say(pick([_('Done.'), _('The end.')]), 700);
        this.sound.play('chime', w.x);
        yield 350;
        for (let i = 0; i < 4; i++) {
            this.impact(w, l.x + rnd(-26, 26), this.mid(l) + rnd(-26, 26), 1);
            l.pic = 'hurt';
            yield 66;
        }
        this.impact(w, l.x, this.mid(l), 3, pick(WORDS));
        this.damage(l, w);
        yield 130;
        yield* this.after(this.launch(l, 0, 1), l);
    }

    // small projectile: little carrot or shuriken
    bolt(p, x, y, ms, extra, done) {
        if (!extra) this.sound.play(p.id === 'kaji' ? 'shuriken' : 'shot', p.x, 1, [0.92, 1.1]);
        const orb = p.id === 'kaji';
        const x0 = p.x + p.dir * 30;
        const y0 = this.mid(p);
        const a = (Math.atan2(y - y0, x - x0) * 180) / Math.PI;
        const left = x < x0;
        this.fx.add({
            extra,
            strip: this.fx.strip(orb ? 'shuri' : 'mini'),
            x: x0,
            y: y0,
            to: [x, y],
            ease: 'lin',
            ms,
            loop: 50,
            z: orb ? 1.1 : 1,
            flip: !orb && !left,
            r: orb ? null : [left ? a - 180 : a, left ? a - 180 : a],
            end: () => {
                this.impact(p, x, y, 1, undefined, extra ? null : undefined);
                if (done) done();
            },
        });
    }

    // rain of projectiles: the one below hops out of the way, until it no longer can
    *rain(w, l) {
        const s = pick([-1, 1]);
        yield [
            this.fly(w, this.cx + s * rnd(120, 330), this.T - 10, 420, { bend: 120 }),
            this.fly(l, this.cx - s * rnd(60, 260), this.F, 420, { bend: -80 }),
        ];
        l.onFloor = true;
        this.face();
        w.say(w === this.a ? _('Carrot rain!') : _('Shuriken rain!'), 1100);
        yield 200;
        for (let i = 0; i < 8; i++) {
            this.face();
            w.pic = i % 2 ? 'shoot' : 'punch';
            const x = l.x;
            const y = this.F - 22;
            const ms = Math.hypot(x - w.x, y - w.y) / 1.5;
            this.bolt(w, x + rnd(-12, 12), y, ms, false, () =>
                this.fx.add({ strip: this.fx.strip('floor'), x, y: this.F - 34, z: 0.8, ms: 380, extra: true })
            );
            for (const d of [-80, 80]) this.bolt(w, x + d + rnd(-14, 14), y, ms * rnd(1, 1.15), true);
            yield Math.max(60, ms - 190);
            const to = clamp(
                l.x + (l.x < this.L + 160 ? 1 : l.x > this.R - 160 ? -1 : pick([-1, 1])) * rnd(95, 150),
                this.L,
                this.R
            );
            const x0 = l.x;
            l.ghost(200, 260);
            l.pic = pick(['leap', 'ball1', 'crouch']);
            l.path(k => [x0 + (to - x0) * k, this.F - 46 * 4 * k * (1 - k)], 170, { ease: 'lin' });
            yield 180;
            l.finish();
            l.onFloor = true;
            l.pic = 'guard';
        }
        l.say(_('Phew...'), 600);
        this.face();
        w.pic = 'raise';
        yield 160;
        w.pic = 'kick';
        yield* this.fly(w, l.x + (w.x < l.x ? -40 : 40), this.F - 10, 230, { ease: 'in', pic: 'kick', then: 'kick' });
        this.strike(w, l, 'kick', 3, pick(WORDS));
        this.damage(l, w);
        yield 90;
        yield* this.after(this.launch(l, w.dir, -0.55), l);
    }

    // curls into a ball and bounces all over the screen
    *pinball(w, l) {
        w.pic = BALL;
        w.picMs = 40;
        w.shaking = 2;
        w.say(_('Vroooom!'), 600);
        w.effect('suck', { x: w.x, y: this.mid(w), z: 1.3, ms: 380, loop: 50 });
        l.pic = 'guard';
        this.sound.play('whirl', w.x, 1, 1.7);
        yield 380;
        w.shaking = 0;
        let n = 0;
        for (let i = 0; i < 4; i++) {
            const s = l.x >= w.x ? 1 : -1;
            yield* this.roll(w, l.x - s * 20, l.y);
            l.dir = -s;
            l.pic = i % 2 ? 'hurt' : 'block';
            this.impact(w, l.x, this.mid(l), 2);
            n++;
            const lx = l.x;
            const ly = l.y;
            const tx = clamp(lx + s * 70, this.L, this.R);
            const ty = clamp(ly + rnd(-60, 60), this.T, this.B);
            l.path(k => [lx + (tx - lx) * k, ly + (ty - ly) * k], 230, { ease: 'out' });
            const wx = s > 0 ? this.R + 34 : this.L - 34;
            const wy = rnd(this.T, this.B);
            yield* this.roll(w, wx, wy);
            w.effect('sonic', { x: wx + s * 20, y: this.mid(w), z: 1.3, ms: 240 });
            this.fx.shake(4, 150);
            this.sound.play('bounce', wx, 1, [0.95, 1.25]);
            // and from there off the floor, just for fun
            if (i % 2) {
                yield* this.roll(w, clamp(wx - s * rnd(200, 420), this.L, this.R), this.F);
                this.fx.add({ strip: this.fx.strip('floor'), x: w.x, y: this.F - 36, ms: 420 });
                this.sound.play('bounce', w.x, 1, 0.8);
            }
            l.pic = 'guard';
            l.finish();
        }
        const s = l.x >= w.x ? 1 : -1;
        yield* this.roll(w, l.x - s * 24, l.y);
        w.picMs = 0;
        this.combo(w, n + 1);
        this.strike(w, l, 'kick', 3, pick(WORDS));
        this.damage(l, w);
        yield 90;
        yield [
            this.after(this.launch(l, s, rnd(-0.4, 0.4)), l),
            this.fly(w, clamp(w.x - s * 60, this.L, this.R), w.y - 40, 380, { turn: false, lean: 0, trail: false }),
        ];
    }

    *roll(p, x, y) {
        const x0 = p.x;
        const y0 = p.y;
        const ms = clamp(Math.hypot(x - x0, y - y0) / 2.1, 80, 420);
        this.sound.play('swish', (x0 + x) / 2, 1.4, 170 / ms);
        p.path(k => [x0 + (x - x0) * k, y0 + (y - y0) * k], ms, { ease: 'lin', ghosts: true, trail: true, turn: true });
        yield ms;
        p.finish();
    }

    // giant carrot or giant orb, held high above the head
    *giant(w, l) {
        const s = l.x > this.cx ? 1 : -1;
        const orb = w.id === 'kaji';
        const big = orb ? 3.2 : 2.1;
        const h = orb ? 173 : 227;
        yield [
            this.fly(w, this.cx - s * 240, this.T + h * 0.55, 480, { bend: 110 }),
            this.fly(l, this.cx + s * 330, this.F, 480, { bend: 60 }),
        ];
        l.onFloor = true;
        this.face();
        w.pic = 'raise';
        w.shaking = 1;
        const y = w.y - 66 - h * 0.42;
        const q = this.fx.add({
            strip: this.fx.strip(orb ? 'orb' : 'mega'),
            x: w.x,
            y,
            z: big,
            ms: Infinity,
            loop: orb ? 40 : 120,
            f: (me, k, t) => {
                if (me.thrown) return;
                const u = clamp((t - me.t0) / 1000, 0, 1);
                me.s = 0.15 + 0.85 * EASE.out(u);
                me.x = w.x + rnd(-2, 2) * u;
                me.y = w.y - 60 - h * 0.45 * me.s;
            },
        });
        w.effect('suck', { x: w.x, y, z: 2.6, ms: 1050, loop: 50, back: true });
        this.sound.play('charge', w.x, 1.3);
        yield 550;
        l.pic = 'look';
        l.say(pick([_('Oh no...'), _("That's huge!")]), 900);
        yield 550;
        w.shaking = 0;
        w.pic = 'shoot';
        q.thrown = true;
        this.sound.play('whoosh', this.cx, 2, 0.8);
        const a = (Math.atan2(this.mid(l) - q.y, l.x - q.x) * 180) / Math.PI - 90;
        this.fx.go(q, l.x - s * 12, this.mid(l) - 34, 380, 'in');
        // the carrot turns its tip towards the target
        if (!orb)
            q.f = () => {
                q.r += (a - q.r) * 0.4;
            };
        l.pic = 'block';
        yield 370;
        const lx = l.x;
        const tx = clamp(lx + s * 120, this.L - 20, this.R + 20); // still tries to hold on
        l.shaking = 3;
        l.pic = 'shoot';
        this.sound.loop('beam', lx, 1.1, 0.8);
        l.path(k => [lx + (tx - lx) * k, this.F], 420, { ease: 'out' });
        this.fx.go(q, tx - s * 16, this.mid(l) - 34, 420, 'out');
        for (let i = 0; i < 4; i++) {
            this.impact(w, q.x + s * 20, this.mid(l) - 6, 1, undefined, 'spark');
            yield 105;
        }
        l.finish();
        l.shaking = 0;
        this.fx.drop(q);
        l.onFloor = true;
        this.sound.unloop('beam');
        this.sound.play('explode', l.x, 1.15, 0.85);
        w.flash(w.colors.auraOut, 120);
        w.burst(w.form, l.x, this.mid(l) - 20, 2.1);
        w.burst(w.form, l.x - s * 70, this.mid(l) - 70, 1.1, 140);
        this.fx.shake(13, 520);
        this.fx.add({ strip: this.fx.strip('floor'), x: l.x, y: this.F - 60, z: 1.9, ms: 620 });
        this.pow(_('KABOOM!'), l.x - s * 60, this.mid(l) - 150);
        l.pic = 'hurt';
        this.damage(l, w, 1.2);
        yield 260;
    }

    // whoever is losing finds more strength
    *awaken(p) {
        const max = p.sheet.forms.length;
        this.face();
        p.say(pick([_("It's not over yet!"), _('Now I mean it!')]), 900);
        this.foe(p).pic = 'guard';
        yield 350;
        yield* this.charge(p, Math.min(max, p.form + (max > 4 ? 2 : 1)), false, 900);
        this.drain(p, -14);
        this.mood(p, 'power');
        this.fx.shake(6, 260);
        this.foe(p).pic = 'block';
        yield 250;
    }

    *charge(p, n, sound, ms = CHARGE_MS) {
        // without the sounds of the fight, the usual one of the transformation plays
        const mixed = this.sound.play('power', this.cx, 0.7, CHARGE_MS / ms);
        p.power(n, mixed || !sound, ms);
        yield ms + 60;
        p.pic = 'guard';
    }

    // ---------- the fight ----------
    *run() {
        const { a, b, duo } = this;
        yield* duo.meet(150);
        a.energy = Math.max(a.energy, 60);
        b.energy = Math.max(b.energy, 60);
        b.say(_('Wanna spar?'), 1300);
        yield 500;
        yield* this.build();
        yield 450;
        a.say(_("I won't go easy on you!"), 1300);
        a.pic = b.pic = 'guard';
        yield 900;
        const left = a.x <= b.x ? a : b;
        const right = this.foe(left);
        this.cut(left, left.char.name.toUpperCase(), 0.26, 1250, 'guard', -1);
        yield 160;
        this.cut(right, right.char.name.toUpperCase(), 0.45, 1090, 'guard', 1);
        yield 1150;
        const lv = p =>
            clamp(Math.round((p.sheet.forms.length * rnd(0.3, 0.8) * p.energy) / 100), 1, p.sheet.forms.length);
        yield [this.charge(a, lv(a), duo.asked), this.charge(b, lv(b), false)];
        this.title(_('FIGHT!'), 0.34, 850);
        this.sound.play('fight', this.cx);
        this.mood(a, 'guard');
        this.mood(b, 'guard');
        yield 350;
        for (const p of [a, b])
            this.fx.add({ strip: this.fx.strip('floor'), x: p.x, y: this.F - 34, ms: 460, back: true });
        yield* this.neutral();

        // to try out a move, give the duo a deck: ['clones:kaji', 'rain'] (the name after the colon wins)
        const deck =
            duo.deck ||
            shuffle(['flurry', 'lightning', 'clash', 'clones', 'chain', 'chase', 'rain', 'pinball', 'dodge', 'duel']);
        for (let i = 0; i < Math.min(ROUNDS, deck.length) && Math.min(a.energy, b.energy) > 22; i++) {
            const weak = a.energy < b.energy ? a : b;
            if (!this.woken && i > 1 && weak.energy < 55 && weak.form < weak.sheet.forms.length) {
                this.woken = true;
                yield* this.awaken(weak);
            }
            // anyone can win a move, with an edge for whoever is in the higher form, proportionally
            const pa = 0.5 + 0.25 * (a.form / a.sheet.forms.length - b.form / b.sheet.forms.length);
            const [move, who] = deck[i].split(':');
            const w = who ? this[who === 'yubi' ? 'a' : 'b'] : Math.random() < pa ? a : b;
            this.now = deck[i];
            yield* this[move](w, this.foe(w));
            a.finish();
            b.finish();
            a.shaking = b.shaking = 0;
            a.body(true);
            b.body(true);
            yield* this.neutral();
        }

        const l = a.energy <= b.energy ? a : b;
        const w = this.foe(l);
        const giant = Math.random() < 0.7;
        w.pic = 'power';
        this.cut(w, giant ? FINAL[w.id] : w.char.shotLine.toUpperCase(), 0.36, 1250, 'power', this.hud.get(w).side);
        yield 1200;
        yield* giant ? this.giant(w, l) : this.clash(w, l, true);
        yield* this.ending(w, l);
    }

    *ending(w, l) {
        const { duo, m } = this;
        this.drain(l, Math.max(0, l.energy - 1));
        l.setForm(0);
        this.mood(l, 'hurt');
        if (l.y < this.F - 4) {
            l.pic = 'hurt';
            yield* this.launch(l, 0, 1);
        } else {
            l.pic = 'sleep1';
            this.stars(l, 1500);
            yield 300;
        }
        l.onFloor = true;
        l.pic = 'dizzy';
        yield* this.fly(w, clamp(l.x + (w.x > l.x ? 170 : -170), this.L, this.R), this.F, 560, {
            bend: rnd(-120, 120),
            then: 'win',
        });
        w.onFloor = true;
        this.title(_('%s wins!').format(w.char.name), 0.34, 1900);
        this.mood(w, 'win');
        this.sound.play('victory', this.cx);
        this.sound.end();
        for (let i = 0; i < 26; i++) {
            // confetti
            const x = this.cx + rnd(-330, 330);
            const z = pick([6, 8, 9]);
            this.fx.add({
                tex: this.fx.dot(pick(['#FFC83D', '#E8505B', '#7BE05A', '#4FB4F5', '#F28C28'])),
                w: z,
                h: z,
                x,
                y: m.y + 130 + rnd(-40, 40),
                to: [x + rnd(-60, 60), m.y + m.height * rnd(0.7, 0.95)],
                ease: 'lin',
                delay: rnd(0, 500),
                ms: rnd(1100, 1700),
                every: 66,
                extra: true,
            });
        }
        for (let i = 0; i < 3; i++) {
            w.pic = i % 2 ? 'happy' : 'win';
            yield 450;
        }
        yield 500;
        // and after the fight, the usual cuddle
        w.setForm(0);
        w.pic = 'stand';
        duo.face();
        w.say(_('You okay? Here!'), 1600);
        yield* duo.hop(w, l.x + (w.x > l.x ? 84 : -84), 60, 220);
        duo.face();
        w.pic = 'eat1';
        yield 700;
        this.fade();
        for (const f of ['eat1', 'eat2', 'eat3', 'happy']) {
            l.pic = f;
            yield 480;
        }
        w.pic = 'stand';
        l.energy = Math.max(l.energy, 40);
        w.energy = Math.max(w.energy, 40);
        l.say(pick([_('You fight well!'), _("I'll win next time!")]), 1500);
        yield 1400;
        yield* duo.hop(w, l.x + (w.x > l.x ? 52 : -52), 40, 220);
        duo.face();
        yield* duo.smooch();
    }

    // the bars leave the stage
    fade() {
        if (this.box) this.box.hide();
    }

    // a normal end lets the last hearts float up; an interruption clears everything
    clean(calm) {
        this.unbeam();
        if (calm) this.sound.end();
        else this.sound.kill();
        this.fx.clear(q => !calm || q.own || q.ms === Infinity);
        this.fx.still();
        if (this.box) {
            this.box.destroy();
            this.box = null;
        }
        this.fx.forget();
    }
}

var api = { Fight };
