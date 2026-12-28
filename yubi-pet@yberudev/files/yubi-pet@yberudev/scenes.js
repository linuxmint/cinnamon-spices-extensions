// Scenes for two: kiss, hug, nap, carrot, dance, tag and fight (fight.js).
// Each scene is a script (see Script in engine.js): `yield 300` waits, `yield [a, b]` runs two at the same time.
const Extension = imports.ui.extension;
const use = f => (Extension.getCurrentExtension ? Extension.getCurrentExtension().imports[f] : require(`./${f}`)).api;
const { _, clamp, rnd, pick, nowMs, oops, EASE, Script } = use('engine');
const { AIR, WALK, RUN, BALL, DANCE, YAWN, BEAT_MS, CARROT_ENERGY, world } = use('rabbit');
const { Fight } = use('fight');

const DUO_MS = [45000, 100000]; // pause between scenes
const FIGHT_EVERY_MS = 900000; // spontaneous fights: at most one every 15 min (silent)
// they can be called into a scene
const FREE = ['idle', 'walk', 'run', 'gesture', 'sleep', 'fly', 'dance', 'type', 'pet', 'sad', 'dizzy'];
const CALM = ['idle', 'walk', 'gesture']; // relaxed: a scene may start by itself

class Duo {
    constructor(a, b, kit) {
        this.a = a;
        this.b = b;
        a.partner = b;
        b.partner = a;
        a.duo = b.duo = this; // a = Yubi, b = Kaji
        this.clock = kit.clock;
        this.fx = kit.fx;
        this.active = null;
        this.script = null;
        this.again = null;
        this.battle = null;
        this.next = nowMs() + 14000;
        this.lastFight = nowMs();
        this.first = true;
        this.job = kit.clock.add(0, t => this.tick(t));
        kit.clock.at(this.job, 4000);
    }

    free(p) {
        return p.wanted && !p.hidden && !p.scripted && FREE.includes(p.state) && (p.ground || p.state === 'fly');
    }

    tick(t) {
        if (this.active) {
            const s = this.script;
            let over = true;
            try {
                over = s.run(t);
            } catch (e) {
                oops(e);
                this.stop();
                return 1000;
            }
            if (!over) return Math.max(1, s.due - t);
            this.end(true);
        }
        const g = this.again;
        if (g) {
            if (t < g.at) return g.at - t;
            this.again = null;
            this.play(g.name, g.asked, g.line, g.tries || 0);
            return 1000;
        }
        return this.auto(t);
    }

    auto(t) {
        const { a, b } = this;
        if (t < this.next) return this.next - t;
        const calm = p => this.free(p) && CALM.includes(p.state) && !p.form && t > p.tiredUntil;
        if (!calm(a) || !calm(b) || t - a.lastKey < 8000) return a.state === 'sleep' || a.hidden ? 30000 : 4000;
        const r = Math.random();
        if (this.first) {
            this.first = false;
            this.play('kiss');
        } else if (
            !world.onBat &&
            !this.fx.lite &&
            t - this.lastFight > FIGHT_EVERY_MS &&
            a.energy > 70 &&
            b.energy > 70 &&
            r < 0.35
        )
            this.play('fight');
        else
            this.play(
                a.energy < 35 || b.energy < 35
                    ? pick(['nap', 'carrot'])
                    : pick(['kiss', 'kiss', 'hug', 'carrot', 'tag', 'nap', 'dance'])
            );
        return 1;
    }

    // he comforts her when a command fails
    comfort() {
        const t = nowMs();
        if (this.active || t - (this.lastComfort || 0) < 60000) return;
        this.lastComfort = t;
        this.again = { name: 'hug', line: _("It'll be okay!"), at: t + 1800 };
        this.clock.at(this.job, 1800);
    }

    play(name, asked, line, tries = 12) {
        const { a, b } = this;
        if (this.active) {
            if (asked) a.say(_('Just a sec!'), 1200);
            return false;
        }
        if (asked && a.wanted !== b.wanted) {
            const [here, away] = a.wanted ? [a, b] : [b, a];
            here.say(_('Not without %s!').format(away.char.name));
            return false;
        }
        if (!this.free(a) || !this.free(b)) {
            // they may be in the middle of a jump
            if (asked && tries) {
                this.again = { name, asked, line, tries: tries - 1, at: nowMs() + 400 };
                this.clock.at(this.job, 400);
            }
            return false;
        }
        this.active = name;
        this.asked = !!asked;
        a.acquire();
        b.acquire();
        this.script = new Script(this[name](a, b, line), this.clock.now());
        this.clock.at(this.job, 1);
        return true;
    }

    // normal end or interruption (click, hide, full screen): drops everything and gives the rabbits their lives back
    end(calm) {
        if (!this.active) return;
        this.active = null;
        this.script = null;
        this.next = nowMs() + rnd(...DUO_MS);
        if (this.battle) {
            this.battle.clean(calm);
            this.battle = null;
        }
        this.a.release();
        this.b.release();
        this.clock.at(this.job, 1000);
    }
    stop() {
        this.end();
    }

    // ---- building blocks ----
    *move(p, x, y, ms, o = {}) {
        const x0 = p.x;
        const y0 = p.y;
        const arc = o.arc || 0;
        if (Math.abs(x - x0) > 3 && !o.keep) p.dir = x > x0 ? 1 : -1;
        p.path(k => [x0 + (x - x0) * k, y0 + (y - y0) * k - arc * 4 * k * (1 - k)], ms, o);
        yield ms;
        p.finish();
    }

    // plays a sequence of frames once, without leaving the spot
    *once(p, pics, ms) {
        const x = p.x;
        p.path(() => [x, p.floorY()], ms, { pics });
        yield ms;
        p.finish();
        p.onFloor = true;
    }

    *ground(p) {
        // comes down to the floor, from wherever it is
        if (p.form) p.setForm(0);
        const fy = p.floorY();
        const h = fy - p.y;
        const m = p.mon();
        if (h > 3) {
            p.picMs = 90;
            p.pic = h > 140 ? ['fall1', 'fall2'] : 'hop5';
            yield* this.move(p, clamp(p.x + p.dir * 30, m.x + 40, m.x + m.width - 40), fy, 180 + Math.sqrt(h) * 24, {
                ease: 'in',
            });
            p.picMs = 0;
        }
        p.onFloor = true;
        p.pic = 'hop6';
        yield 90;
        p.pic = 'stand';
    }

    *hop(p, x, step = 62, ms = 250) {
        const n = Math.ceil(Math.abs(x - p.x) / step);
        const x0 = p.x;
        if (n) {
            p.pic = 'hop1';
            yield 66;
        }
        for (let i = 1; i <= n; i++) {
            yield* this.move(p, x0 + ((x - x0) * i) / n, p.floorY(), ms, { arc: 22, ease: 'lin', pics: AIR });
            p.onFloor = true;
            p.pic = 'hop6';
            yield 45;
        }
        p.pic = 'stand';
    }

    // walks or runs to x (v = px/s)
    *stride(p, x, pics, picMs, v) {
        p.picMs = picMs;
        p.pic = pics;
        yield* this.move(p, x, p.floorY(), Math.max(60, (Math.abs(x - p.x) / v) * 1000), { ease: 'lin' });
        p.picMs = 0;
        p.onFloor = true;
        p.pic = 'stand';
    }
    run(p, x, v = 330) {
        return this.stride(p, x, RUN, 66, v);
    }

    // close by, walking; far away, she hops and he does the ninja run
    go(p, x) {
        return Math.abs(x - p.x) < 100
            ? this.stride(p, x, WALK, 99, 110)
            : p.char.main
              ? this.hop(p, x)
              : this.run(p, x);
    }

    *meet(gap = 50) {
        // they meet on the floor, facing each other
        const { a, b } = this;
        const m = a.mon();
        yield [this.ground(a), this.ground(b)];
        const c = clamp((a.x + b.x) / 2, m.x + 90, m.x + m.width - 90);
        const s = a.x <= b.x ? 1 : -1;
        yield [this.go(a, c - (s * gap) / 2), this.go(b, c + (s * gap) / 2)];
        this.face();
    }

    face() {
        const { a, b } = this;
        a.dir = b.x >= a.x ? 1 : -1;
        b.dir = -a.dir;
        a.schedule(1);
        b.schedule(1);
    }

    heart(x, y) {
        this.fx.add({
            tex: this.a.heart,
            w: 35,
            h: 30,
            x,
            y: y - 15,
            to: [x, y - 76],
            ease: 'io',
            ms: 1150,
            every: 66,
            f: (q, k) => {
                q.s = k < 0.4 ? 1.25 * EASE.back(k / 0.4) : 1.25;
                q.o = k < 0.6 ? 255 : (255 * (1 - k)) / 0.4;
            },
        });
    }

    *smooch() {
        const { a, b } = this;
        const s = a.dir;
        a.pic = b.pic = 'blink';
        a.tilt(8 * s, 0);
        b.tilt(-8 * s, 0);
        yield [
            this.move(a, a.x + 5 * s, a.y, 260, { keep: true }),
            this.move(b, b.x - 5 * s, b.y, 260, { keep: true }),
        ];
        a.onFloor = b.onFloor = true;
        this.heart((a.x + b.x) / 2, a.y - a.h * 0.8);
        a.say(_('Mwah!'), 1000);
        yield 1100;
        a.tilt(0, 0);
        b.tilt(0, 0);
        a.pic = b.pic = 'happy';
        a.hearts(2);
        b.hearts(2);
        yield 1100;
    }

    *share() {
        // one carrot for two
        const { a, b } = this;
        a.picMs = b.picMs = 150;
        for (const i of [1, 2, 3]) {
            a.pic = [`eat${i}`, `chew${i}`];
            b.pic = [`chew${i}`, `eat${i}`];
            yield 650;
        }
        a.pic = b.pic = ['happy', 'happy2'];
        yield 650;
        a.picMs = b.picMs = 0;
        a.pic = b.pic = 'happy';
        [a, b].forEach(p => {
            p.energy = Math.min(100, p.energy + CARROT_ENERGY);
            p.tiredUntil = 0;
        });
    }

    // ---- scenes ----
    *kiss(a, b) {
        yield* this.meet(56);
        if (Math.random() < 0.5) {
            // he brings her a flower
            b.pic = 'flower1';
            b.say(_('For you!'), 1200);
            yield 1100;
            b.pic = 'happy';
            a.pic = 'flower1';
            yield 300;
            a.pic = 'flower2';
            a.say(_('Smells so good!'), 1200);
            yield 1300;
            a.pic = 'happy';
        } else {
            b.say(pick([_('Hey, beautiful!'), _('I missed you!'), _('Yubi...')]), 1300);
            yield* this.once(b, ['hi1', 'hi2', 'hi1', 'hi2', 'front', 'stand'], 900);
            yield 300;
        }
        yield* this.smooch();
        a.say(pick([_('Hehe!'), _('My ninja!'), _('I like you!')]), 1500);
        yield 1300;
    }

    *hug(a, b, line) {
        yield* this.meet(46);
        if (line) {
            a.pic = ['sad1', 'sad2'];
            b.say(line, 2000);
        }
        yield line ? 1300 : 300;
        const s = a.dir;
        b.pic = 'dance1';
        a.pic = 'blink';
        a.tilt(6 * s, 0);
        b.tilt(-6 * s, 0);
        for (let i = 0; i < 3; i++) {
            a.hearts(1);
            yield 550;
        }
        a.tilt(0, 0);
        b.tilt(0, 0);
        a.pic = b.pic = 'happy';
        yield 900;
    }

    *carrot(a, b) {
        yield* this.meet(84);
        b.say(_('I brought you a carrot!'), 1700);
        b.pic = 'eat1';
        yield 1500;
        a.say(_('So sweet!'), 1300);
        yield* this.share();
        a.hearts(2);
        yield 900;
    }

    *nap(a, b) {
        yield* this.meet(70);
        a.say(_("I'm so sleepy..."), 1400);
        yield [
            this.once(a, YAWN, 1050),
            (function* (d) {
                yield 350;
                yield* d.once(b, YAWN, 1050);
            })(this),
        ];
        a.pic = b.pic = 'loaf';
        yield 600;
        a.pic = b.pic = ['sleep1', 'sleep2'];
        a.picMs = b.picMs = 960;
        for (let i = 0; i < 9; i++) {
            const p = i % 2 ? b : a;
            p.energy = Math.min(100, p.energy + 8);
            p.floatUp(this.fx.strip('zed').at(0), 15, 15, 12, 1600, 200);
            if (i === 4) this.heart((a.x + b.x) / 2, a.y - 34);
            yield 1300;
        }
        a.picMs = b.picMs = 0;
        a.pic = b.pic = 'happy';
        yield 700;
    }

    *dance(a, b) {
        yield* this.meet(76); // the same dance, one mirroring the other
        const ms = (DANCE.length * BEAT_MS) / 2;
        const notes = function* () {
            for (let i = 0; i < 8; i++) {
                const p = i % 2 ? b : a;
                p.floatUp(p.note, 15, 15, rnd(-30, 20), 1200, 150);
                yield ms / 8;
            }
        };
        yield [this.once(a, DANCE, ms), this.once(b, DANCE, ms), notes()];
        a.pic = b.pic = 'happy';
        a.hearts(2);
        yield 900;
    }

    *tag(a, b) {
        yield* this.meet(80);
        a.say(_('Catch me!'), 1100);
        yield 900;
        const m = a.mon();
        let to = a.x < m.x + m.width / 2 ? m.x + m.width - 130 : m.x + 130;
        for (let i = 0; i < 2; i++) {
            const s = to > a.x ? 1 : -1;
            const duo = this;
            const chase = function* () {
                yield 620; // gives her a head start
                yield* duo.run(b, to - s * 95, 430);
            };
            yield [this.hop(a, to, 92, 200), chase()];
            if (!i) {
                this.face();
                a.say(_('Hehe!'), 700);
                yield 300;
                // somersault over him
                yield* this.move(a, b.x - s * 80, a.floorY(), 520, {
                    arc: 130,
                    pics: ['hop2', 'hop3', ...BALL, 'hop5', 'hop5'],
                });
                a.onFloor = true;
            }
            to = to > m.x + m.width / 2 ? m.x + 230 : m.x + m.width - 230;
        }
        yield* this.run(b, a.x + (b.x > a.x ? 50 : -50));
        this.face();
        b.say(_('Got you!'), 1300);
        yield 1000;
        yield* this.smooch();
    }

    *fight() {
        this.lastFight = nowMs();
        this.battle = new Fight(this);
        yield* this.battle.run();
    }

    destroy() {
        this.stop();
        this.clock.remove(this.job);
    }
}

var api = { Duo };
