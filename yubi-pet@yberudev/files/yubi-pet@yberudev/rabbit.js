// One rabbit (Yubi or Kaji): body, physics, a will of its own, powers and flight.
// What sets them apart is in CHARS. tick() returns how many ms it may sleep until the next
// change, so a rabbit standing still only wakes up to blink or to decide what to do next.
const Clutter = imports.gi.Clutter;
const Cinnamon = imports.gi.Cinnamon;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Meta = imports.gi.Meta;
const St = imports.gi.St;
const Main = imports.ui.main;
const Extension = imports.ui.extension;
const use = f => (Extension.getCurrentExtension ? Extension.getCurrentExtension().imports[f] : require(`./${f}`)).api;
const { _, SCALE, STEP, clamp, rnd, pick, nowMs, oops, until, EASE, texture, colorOf } = use('engine');
const { sign } = use('letters');

// ---- Settings ----
const GRAVITY = 1500; // px/s^2
const HOP = { vx: 120, vy: 260 };
const LEAP = { vx: 165, vy: 335 }; // small hop and happy leap
const DASH = { vx: 225, vy: 190 }; // Yubi runs in long, low hops
const RUN_V = 240;
const RUN_MS = 66; // Kaji does the ninja run (px/s, ms per frame)
const WALK_STEP = 6;
const WALK_MS = 99; // walking, each frame advances 2 pixels of the drawing: the paws never skate
const BREATH_MS = 1320; // how often the chest fills or empties
const BLINK_MS = 3399;
const JUMP_CLEAR = 36; // clearance above a window when jumping onto it
const MAX_JUMP_DX = 520;
const THROW_MAX = 1100; // top speed when thrown
const IDLE_MS = [1800, 5600]; // pause between actions (twice as long on battery)
const SLEEPY_MS = 45000; // nobody has touched the computer for 45 s: no more running around
const SLEEP_AFTER_MS = 120000;
const CALM_MS = 850; // shedding the transformation, after landing
const DEEP_MS = 180000; // asleep for 3 min while you are away: stays still and uses nothing
const LOW_BATTERY = 20;
const LOW_EVERY_MS = 600000;
const FOLLOW_FOCUS = 0.35; // chance of jumping onto the window you just focused
const APP_SAY_GAP_MS = 12000; // at most one comment about an app every 12 s
const TYPE_KEYS = 6;
const TYPE_WINDOW_MS = 3000;
const TYPE_STOP_MS = 2500;
const DANCE_MS = 6000;
const BEAT_MS = 300;
const AURA_MS = 132; // ms per frame of the aura
const HIT_MS = 300; // the click box follows the rabbit at most every 300 ms
// the favorite perch: when one opens, Yubi flies to it, and flights end on it
const TERMINAL =
    /terminal|terminator|ghostty|kitty|konsole|xterm|rxvt|tilix|alacritty|wezterm|ptyxis|^foot|guake|yakuake|tabby/i;
const APPS = [
    // window class -> what she says when it opens
    [TERMINAL, [_('Hacker mode!'), _('sudo carrot!')]],
    [
        /firefox|chrom|brave|opera|vivaldi|librewolf|\bzen\b|epiphany|edge/i,
        [_("Let's surf!"), _('Search for bunnies!')],
    ],
    [/nemo|nautilus|thunar|dolphin|caja|pcmanfm/i, [_('Time to tidy up!'), _("Where's the carrot?")]],
    [/code|codium|sublime|xed|jetbrains|android|gedit|kate|geany|emacs|vim/i, [_("Let's code!"), _('No bugs today!')]],
    [/libreoffice|soffice|onlyoffice|xreader|evince|okular/i, [_('Lots of work?'), _("I'll read with you!")]],
    [/gimp|inkscape|krita|drawing|pix|blender/i, [_('What an artist!'), _('Draw me!')]],
    [/vlc|celluloid|mpv|totem|hypnotix/i, [_('Bring popcorn!')]],
    [/spotify|rhythmbox|music|lollypop/i, [_('Music!')]],
    [/steam|lutris|heroic|game/i, [_('I want to play too!')]],
    [/calc/i, ['1 + 1 = 2!']],
    [/xlet-settings/i, [_('What are we changing?'), _('Take your pick!')]], // not "Ooh, Xlet-settings.py!"
];
const drain = f => 0.5 + 0.22 * f; // energy per second at level f (1: ~2 min, 7: ~45 s)
const POWER_COST = n => 4 + 2 * n; // energy to transform into level n
const REGEN = 0.7;
const REGEN_SLEEP = 2.5;
const CARROT_ENERGY = 30;
const COST = { blast: 8, dash: 3, clones: 10, spiral: 1, loop: 1, eight: 1 };
const CHARGE_MS = 1500; // charging up (the sound explodes at 1.5 s)
const DODGE_CHANCE = 0.75;
const DODGE_GAP_MS = 1500; // now and then it lets itself be caught
const BAR_LEFT = 40;
const BAR_RIGHT = 120;
// standing on a title bar: margins (the buttons are on the right) and how far over it they may reach
const BAR_SLACK = 12;
const FLY_MS = [18000, 40000]; // how long a flight lasts before landing
const VISIT_MS = [2500, 6500]; // how long it circles the terminal you opened before landing on it
const AUTO_POWER_MS = 600000; // transforms on its own at most every 10 min (silent)
const IGNORE = /conky|screensaver|cinnamon$/i;
const CHARS = {
    yubi: {
        name: 'Yubi',
        main: true,
        forms: [
            _('Super Yubi!'),
            _('Super Yubi 2!'),
            _('Super Yubi 3!'),
            _('Goddess Yubi!'),
            _('Blue Yubi!'),
            _('Instinct awakening...'),
            _('Supreme Instinct!'),
        ],
        hello: _("Hi! I'm Yubi!"),
        teleport: 5,
        dodge: 6,
        shot: 'mini',
        shotLine: _('Carrot blast!'),
        pet: [_('Hehe!'), _('More pets!'), _('I like you!'), _('Boing!')],
        idle: [
            _('Got any carrots?'),
            _("Let's get things done!"),
            _('Drink some water!'),
            _('What a cute window!'),
            _('Time for a break?'),
            _('Kaji is so cute...'),
        ],
        tricks: ['loop', 'loop', 'eight', 'dash', 'spiral', 'blast'],
        likes: { flower: 2.5, twirl: 1.2 },
    },
    kaji: {
        name: 'Kaji',
        main: false,
        forms: [_('Hermit Mode!'), _('Fox Cloak!'), _('Golden Fox!'), _('Six Orbs Mode!')],
        hello: _("And I'm Kaji!"),
        teleport: 3,
        dodge: 99,
        shot: 'orb',
        shotLine: _('Spiral Orb!'),
        pet: [_('Heh heh!'), _("I'm a ninja!"), _('Again!'), _('Boing!')],
        idle: [
            _('Time to train!'),
            _('I never give up!'),
            _("Where's Yubi?"),
            _("I'm so hungry!"),
            _('Silent like a ninja...'),
        ],
        tricks: ['loop', 'dash', 'spiral', 'blast', 'clones', 'clones'],
        likes: { train: 2, seals: 1.5 },
    },
};
const HEART = ['.rr.rr.', 'rrrrrrr', 'rrrrrrr', '.rrrrr.', '..rrr..', '...r...'];
const NOTE = ['..oooo', '..o..o', '..o..o', '.oo.oo', 'ooo.oo', 'oo....'];
const BALL = ['ball1', 'ball2', 'ball3', 'ball4'];
const WALK = ['walk1', 'walk2', 'walk3', 'walk4'];
const RUN = ['run1', 'run2', 'run3', 'run4'];
const AIR = ['hop2', 'hop3', 'hop4', 'hop4', 'hop5', 'hop5'];
const MOVES = ['dance1', 'dance1', 'dance2', 'dance2'];
const ARMS = ['dance3', 'dance3', 'dance4', 'dance4'];
const TWIRL = ['side', 'rear', '-side', 'front'];
// one frame every half beat
const DANCE = [
    ...MOVES,
    ...MOVES,
    ...ARMS,
    ...ARMS,
    ...MOVES,
    ...TWIRL,
    ...TWIRL,
    'cheer',
    'cheer',
    'happy2',
    'happy2',
];
// transformed forms only have the poses for fighting and flying: anything missing uses the closest one
const LIKE = {
    hop1: 'crouch',
    hop2: 'leap',
    hop3: 'leap',
    hop4: 'leap',
    hop5: 'leap',
    hop6: 'land',
    fall1: 'fall',
    fall2: 'fall',
    held1: 'held',
    held2: 'held',
    happy2: 'happy',
    dance3: 'dance1',
    dance4: 'dance2',
    chew1: 'eat1',
    chew2: 'eat2',
    chew3: 'eat3',
    cheer: 'win',
    side: 'happy',
    rear: 'happy',
};

// ---------- idle gestures ----------
// f: frames in a row ("-" in front = mirrored). ms: how long each one lasts, a multiple of the clock step. Optional:
// each(p, i) runs on every frame, end(p) at the end, say (lines, now and then), sink (px the drawing moves down) and
// ok(p), which tells whether it can be done here
const again = (n, ...f) => Array(Math.round(n)).fill(f).flat();
const YAWN = ['blink', 'yawn1', 'yawn2', 'yawn2', 'yawn2', 'yawn1', 'blink'];
const GESTURES = {
    wash: {
        ms: 132,
        f: () => [...again(rnd(3, 6), 'wash1', 'wash2', 'wash3', 'wash2'), 'wash1', 'happy', 'happy', 'happy'],
    },
    ear: { ms: 165, f: () => [...again(rnd(4, 7), 'earwash1', 'earwash2'), 'twitch', 'stand'] },
    scratch: { ms: 66, f: () => [...again(rnd(8, 14), 'scratch1', 'scratch2'), ...again(6, 'happy')] },
    yawn: { ms: 165, f: () => YAWN },
    stretch: {
        ms: 165,
        f: () => [...YAWN, 'crouch', ...again(6, 'stretch'), 'crouch', 'hop7', 'happy', 'happy2', 'happy'],
    },
    look: {
        ms: 396,
        f: () =>
            pick([
                ['look', 'look', 'stand', 'up', 'up'],
                ['up', 'up', 'look', 'stand', 'look'],
                ['look', 'blink', 'look', 'look'],
            ]),
    },
    ears: {
        ms: 99,
        f: () =>
            pick([
                ['twitch', 'stand', 'twitch', 'stand', 'stand'],
                ['twitch2', 'stand', 'twitch', 'stand', 'twitch2'],
            ]),
    },
    alert: { ms: 264, f: () => ['tall1', 'tall1', 'tall2', 'tall2', 'tall2', 'tall1', 'tall1'] },
    you: { ms: 297, f: () => ['front', 'front', 'fblink', 'front', 'front', 'front', 'fblink', 'front'] },
    hi: {
        ms: 165,
        f: () => [...again(4, 'hi1', 'hi2'), 'front', 'fblink', 'front'],
        say: [_('Hello!'), _('Hi!'), _('Are you there?'), _('How are you?')],
    },
    wave: { ms: 165, f: () => again(4, 'wave1', 'wave2') },
    cheer: { ms: 132, f: () => [...again(4, 'cheer', 'happy2'), 'happy'] },
    work: {
        ms: 165,
        f: () => [
            ...again(rnd(7, 12), 'type1', 'type2'),
            'look',
            'look',
            'look',
            ...again(rnd(4, 8), 'type1', 'type2'),
            'cheer',
            'happy2',
            'cheer',
            'happy2',
        ],
        say: [_('Beep beep boop...'), _('Just one more line!'), _('Compiling...')],
    },
    twirl: { ms: 66, f: () => [...TWIRL, ...TWIRL, ...again(6, 'cheer')] },
    shake: { ms: 66, f: () => [...again(4, 'shake1', 'shake2'), ...again(5, 'happy')] },
    loaf: {
        ms: 264,
        f: () => [
            ...again(9, 'loaf'),
            'loaf3',
            ...again(7, 'loaf'),
            'loaf2',
            'loaf',
            'loaf2',
            ...again(9, 'loaf'),
            'loaf3',
            'loaf3',
            'loaf',
            'loaf',
        ],
    },
    sit: {
        ms: 330,
        sink: 4 * SCALE,
        f: () => again(rnd(2, 4), ...again(5, 'sit1'), 'sit4', ...again(4, 'sit2', 'sit1', 'sit3', 'sit1')),
        ok: p => p.ground.win && p.plat && p.holds(p.plat, p.x - 20) && p.holds(p.plat, p.x + 20),
    },
    dig: {
        ms: 99,
        f: () => again(rnd(7, 11), 'dig1', 'dig2'),
        each: (p, i) => i % 2 || p.crumb(),
        end: p => {
            if (Math.random() < 0.3) {
                p.act('eat');
                p.say(_('A carrot!'), 1500);
            }
        },
    },
    flower: {
        ms: 231,
        f: () => ['crouch', 'flower1', 'flower1', 'flower1', ...again(6, 'flower2'), 'flower1', 'happy', 'happy2'],
        each: (p, i) => i === 6 && p.hearts(1),
        say: [_('Smells so good!'), _('For me?')],
    },
    seals: {
        ms: 132,
        f: () => [...again(5, 'seal1', 'seal2'), ...again(3, 'twitch', 'stand', 'look')],
        each: (p, i) => {
            if (i === 10) {
                p.smoke(p.x + p.dir * 44, p.y - 24, 0.8);
                p.say(pick([_('Almost!'), _('Hmm...'), _('I need more practice!')]), 1300);
            }
        },
    },
    train: {
        ms: 165,
        f: () => ['guard', 'punch', 'guard', 'kick', 'guard', 'punch', 'guard', 'upper', 'guard', 'win', 'win', 'win'],
        each: (p, i) =>
            i % 2 &&
            i < 8 &&
            p.effect('hit', { x: p.x + p.dir * 34, y: p.y - (i === 7 ? 56 : 28), z: 0.75, ms: 130, extra: true }),
        say: [_('Hah!'), _('One, two!')],
    },
};
function choose(list) {
    // { name: weight } -> a random name
    let r = Math.random() * Object.values(list).reduce((a, b) => a + b, 0);
    for (const k in list) if ((r -= list[k]) < 0) return k;
    return null;
}

const classOf = w => `${w.get_wm_class() || ''} ${w.get_wm_class_instance() || ''}`;

// ---------- windows: both rabbits need them, so the result is kept for a moment ----------
const world = { t: 0, list: null, onBat: false, scale: 1 };
const worldChanged = () => {
    world.list = null;
};

// The rabbits count in their own pixels: whatever comes from the screen is divided by how much they are enlarged
const own = r =>
    world.scale === 1
        ? r
        : { x: r.x / world.scale, y: r.y / world.scale, width: r.width / world.scale, height: r.height / world.scale };
const frame = win => own(win.get_frame_rect());
const pointer = () => {
    const [x, y, mods] = global.get_pointer();
    return [x / world.scale, y / world.scale, mods];
};

function windows() {
    // bottom to top, only the visible ones on this workspace
    const ws = global.workspace_manager.get_active_workspace();
    return global
        .get_window_actors()
        .map(a => a.get_meta_window())
        .filter(
            w =>
                w &&
                !w.minimized &&
                w.showing_on_its_workspace() &&
                w.located_on_workspace(ws) &&
                [Meta.WindowType.NORMAL, Meta.WindowType.DIALOG, Meta.WindowType.UTILITY].includes(w.get_window_type())
        );
}

// Where to stand on a window with frame r: on top. A terminal almost touching the top of screen m leaves no room
// above it for a rabbit of height h: there they stand on the title bar, with just enough room for the ears
function ledge(win, r, m, h) {
    const top = m.y + h;
    if (
        r.y >= top ||
        !TERMINAL.test(classOf(win)) ||
        own(win.frame_rect_to_client_rect(win.get_frame_rect())).y + BAR_SLACK < top
    )
        return r;
    return { x: r.x + BAR_LEFT, y: top, width: r.width - BAR_LEFT - BAR_RIGHT, height: r.y + r.height - top };
}

class Pet {
    // kit: clock, fx (effects), scale, sheets (the drawings), sounds and settings
    constructor(id, kit) {
        this.id = id;
        this.char = CHARS[id];
        this.kit = kit;
        this.fx = kit.fx;
        const sheet = kit.sheets[id];
        this.w = sheet.w * SCALE;
        this.h = sheet.h * SCALE;
        this.sheet = sheet;
        this.tex = {};
        this.auraTex = {}; // textures, created when needed
        this.form = 0;
        this.look = 0;
        this.energy = 100;
        this.tiredUntil = 0;
        this.energyAt = nowMs();
        this.scripted = false;
        this.dodgeAt = 0;
        this.ptr = [0, 0];
        this.jig = 0;
        this.sink = 0;
        this.spin = 0;
        this.turning = 0;
        this.skip = null;
        this.gait = HOP;
        this.rev = 0;
        this.blinkOff = this.char.main ? 0 : 51 * STEP;
        this.heart = texture(HEART, sheet.palette, false);
        this.note = texture(NOTE, sheet.palette, false);

        const actor = (w, h, p) => {
            const a = new Clutter.Actor({ width: w, height: h, reactive: false, visible: p !== false });
            a.set_content_scaling_filters(Clutter.ScalingFilter.NEAREST, Clutter.ScalingFilter.NEAREST);
            this.layer.add_child(a);
            return a;
        };
        this.layer = this.fx.layer();
        this.fx.world.insert_child_below(this.layer, this.fx.front);
        this.aw = sheet.aura.w * SCALE;
        this.ah = sheet.aura.h * SCALE;
        this.aura = actor(this.aw, this.ah, false);
        this.aura.set_pivot_point(0.5, 1 - this.h / 2 / this.ah);
        this.sprite = actor(this.w, this.h);
        this.sprite.set_pivot_point(0.5, 0.5);
        this.bubble = sign({
            dot: 2,
            scale: kit.scale,
            color: '#4A3228',
            plate: '#FFF1DC',
            pad: [4, 2],
            border: '#4A3228',
            line: true,
        });
        this.bubble.hide();
        this.layer.add_child(this.bubble);
        this.bar = new Clutter.Actor({ width: 46, height: 7, background_color: colorOf('#2B1A16'), visible: false });
        this.barFill = new Clutter.Actor({ x: 2, y: 2, width: 42, height: 3 });
        this.barFill.set_pivot_point(0, 0);
        this.bar.add_child(this.barFill);
        this.layer.add_child(this.bar);
        // 4 px free at the bottom: it does not cover the edge that calls the panel
        this.hit = new St.Widget({
            reactive: true,
            opacity: 0,
            width: 13 * SCALE * kit.scale,
            height: (this.h - 4) * kit.scale,
        });
        Main.layoutManager.addChrome(this.hit, { visibleInFullscreen: false });
        this.hit.connect('button-press-event', (a, ev) => this.onPress(ev));
        this.hit.connect('scroll-event', (a, ev) => {
            const d = ev.get_scroll_direction();
            if (this.state !== 'charge' && nowMs() > (this.scrollAt || 0)) {
                this.scrollAt = nowMs() + 400;
                if (d === Clutter.ScrollDirection.UP) this.want(() => this.power(this.form + 1));
                else if (d === Clutter.ScrollDirection.DOWN && this.form) this.want(() => this.power(this.form - 1));
            }
            return Clutter.EVENT_STOP;
        });

        const m = this.mon();
        this.x = m.x + m.width * rnd(0.25, 0.75);
        this.y = m.y - 10; // falls from the sky on arrival
        this.vx = 0;
        this.vy = 0;
        this.dir = 1;
        this.ground = null; // { win|null, y, rx }
        this.state = 'air';
        this.until = 0;
        this.hops = 0;
        this.frame = '';
        this.wanted = kit.settings[id];
        this.hidden = false;
        this.last = nowMs();
        this.lastHit = 0;
        this.bubbleUntil = 0;
        this.lastLow = -1e12;
        this.zAt = 0;
        this.trailAt = 0;
        this.ghostAt = 0;
        this.greet = true;
        this.keys = [];
        this.nkeys = 0;
        this.lastKey = 0;
        this.wish = null;
        this.lastApp = 0;
        this.players = new Set();
        this.timeouts = new Set();
        this.sigs = [];
        this.partner = null;
        this.duo = null;
        try {
            this.idle = Meta.IdleMonitor.get_core();
        } catch {
            this.idle = null;
        }
        this.job = kit.clock.add(1, t => this.tick(t));
        this.connectWorld();

        if (this.char.main) this.watchPower();
        this.refreshHidden();
        this.schedule(1);
    }

    mon() {
        const m = Main.layoutManager.primaryMonitor;
        if (m !== this.seen) {
            this.seen = m;
            this.monitor = { ...own(m), index: m.index };
        }
        return this.monitor;
    }

    // on battery they save energy, and Yubi celebrates when the power comes back. Asked through D-Bus without waiting:
    // on a computer without UPower, its library would freeze the desktop for a while
    watchPower() {
        const watch = (path, type, name, fn) =>
            Gio.DBusProxy.new_for_bus(
                Gio.BusType.SYSTEM,
                Gio.DBusProxyFlags.NONE,
                null,
                'org.freedesktop.UPower',
                path,
                type,
                null,
                (o, r) => {
                    let p;
                    try {
                        p = Gio.DBusProxy.new_for_bus_finish(r);
                    } catch {
                        return; // no UPower: as if always plugged in
                    }
                    const read = () => {
                        const v = p.get_cached_property(name);
                        if (v) fn(v.deep_unpack());
                    };
                    if (this.subs) {
                        read();
                        this.on(p, 'g-properties-changed', read);
                    }
                }
            );
        watch('/org/freedesktop/UPower', 'org.freedesktop.UPower', 'OnBattery', b => {
            if (b === world.onBat) return;
            world.onBat = b;
            if (!b && this.state !== 'held') {
                this.say(_('Energy!'));
                this.want(() => this.power(this.form + 1));
            }
        });
        watch('/org/freedesktop/UPower/devices/DisplayDevice', 'org.freedesktop.UPower.Device', 'Percentage', pc => {
            this.battery = pc;
        });
    }
    bottom() {
        const m = this.mon();
        return m.y + m.height;
    }
    awayMs() {
        return this.idle ? this.idle.get_idletime() : 0;
    }

    // floor: the top of the bottom panel if it is in sight (when hidden, 1 px of it is left). Only measured
    // again when the panel moves
    floorY() {
        return this.floor;
    }
    measureFloor() {
        const b = this.bottom();
        const a = this.panel && this.panel.actor;
        const y = a && a.visible ? a.y / world.scale : b;
        this.floor = y < b - 2 && y > b - 200 ? Math.round(y) : b;
    }

    schedule(ms) {
        this.kit.clock.at(this.job, ms);
    }

    // ---------- the world: panel, windows, music, terminal ----------
    on(obj, name, fn) {
        this.sigs.push([
            obj,
            obj.connect(name, (...a) => {
                try {
                    fn(...a);
                } catch (e) {
                    oops(e);
                }
            }),
        ]);
    }

    later(ms, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this.timeouts.delete(id);
            try {
                fn();
            } catch (e) {
                oops(e);
            }
            return GLib.SOURCE_REMOVE;
        });
        this.timeouts.add(id);
    }

    watchPanel() {
        const p = Main.panelManager.getPanel(this.mon().index, 1); // 1 = bottom
        if (p === this.panel) return;
        this.unwatchPanel();
        this.panel = p || null;
        if (p)
            this.panelSigs = ['notify::y', 'notify::visible'].map(s => p.actor.connect(s, () => this.onPanelMoved()));
        this.measureFloor();
    }

    unwatchPanel() {
        (this.panelSigs || []).forEach(id => {
            try {
                this.panel.actor.disconnect(id);
            } catch {
                /* that panel no longer exists */
            }
        });
        this.panelSigs = null;
    }

    // the panel slides: whoever is on the floor goes with it, in the same frame
    onPanelMoved() {
        this.measureFloor();
        if (this.hidden || !this.ground || this.ground.win || this.state === 'held') return;
        const y = this.floorY();
        if (y === this.y) return;
        this.y = y;
        this.place(false);
    }

    // where it is standing. On a window, it listens to that window's signals instead of checking all the time
    get ground() {
        return this._ground;
    }
    set ground(g) {
        this._ground = g;
        const win = g && g.win ? g.win : null;
        const seat = this.seat;
        if ((seat ? seat.win : null) === win) return;
        if (seat)
            seat.ids.forEach(id => {
                try {
                    seat.win.disconnect(id);
                } catch {
                    /* that window no longer exists */
                }
            });
        this.seat = win && {
            win,
            ids: [
                win.connect('position-changed', () => this.ride()),
                win.connect('size-changed', () => this.ride()),
                win.connect('unmanaged', () => {
                    worldChanged();
                    this.schedule(1);
                }),
            ],
        };
    }

    // the window it is standing on moved: go with it, in the same frame
    ride() {
        const g = this.ground;
        if (!g || !g.win || this.hidden || this.state === 'held') return;
        try {
            const r = frame(g.win);
            this.x += r.x - g.rx;
            g.rx = r.x;
            this.y = g.y = ledge(g.win, r, this.mon(), this.h).y;
        } catch {
            /* it is closing: the next step finds out */
        }
        worldChanged();
        this.place(false);
        this.schedule(1);
    }

    refreshHidden() {
        const hide = !this.wanted || global.display.get_monitor_in_fullscreen(this.mon().index);
        if (hide === this.hidden) return;
        this.hidden = hide;
        this.layer.visible = !hide;
        this.hit.visible = !hide;
        if (hide && this.scripted && this.duo) this.duo.stop();
        if (hide && this.state === 'held') this.leave(0, 0);
        if (hide) this.tailOn(false);
        this.last = nowMs();
        this.watchTyping();
        this.schedule(1);
    }

    connectWorld() {
        this.measureFloor();
        this.watchPanel();
        this.watchTyping();
        const moved = () => {
            worldChanged();
            if (this.ground && this.ground.win) this.schedule(1);
        };
        this.on(global.display, 'restacked', moved);
        this.on(global.window_manager, 'minimize', moved);
        this.on(global.window_manager, 'switch-workspace', moved);
        this.on(global.display, 'in-fullscreen-changed', () => this.refreshHidden());
        this.on(Main.layoutManager, 'monitors-changed', () => {
            this.watchPanel();
            this.measureFloor();
            moved();
            this.schedule(1);
        });
        if (this.char.main)
            this.on(global.display, 'window-created', (display, w) => this.later(1100, () => this.onOpened(w)));
        if (this.char.main)
            this.on(global.display, 'notify::focus-window', () => {
                const w = global.display.focus_window;
                this.watchTyping();
                if (w && Math.random() < FOLLOW_FOCUS)
                    this.later(900, () => {
                        if (global.display.focus_window !== w) return;
                        this.want(() => {
                            if (!this.act('window', true, w) && this.form && TERMINAL.test(classOf(w))) this.flyTo(w);
                        });
                    });
            });

        const bus = Gio.DBus.session;
        this.subs = [
            bus.signal_subscribe(
                null,
                'org.freedesktop.DBus.Properties',
                'PropertiesChanged',
                '/org/mpris/MediaPlayer2',
                'org.mpris.MediaPlayer2.Player',
                Gio.DBusSignalFlags.NONE,
                (c, sender, p, i, s, v) => {
                    const st = v.deep_unpack()[1].PlaybackStatus;
                    if (st) this.onMusic(sender, st.deep_unpack());
                }
            ),
            bus.signal_subscribe(
                'org.freedesktop.DBus',
                'org.freedesktop.DBus',
                'NameOwnerChanged',
                '/org/freedesktop/DBus',
                null,
                Gio.DBusSignalFlags.NONE,
                (c, sender, p, i, s, v) => {
                    if (!this.players.size) return;
                    const [name, , owner] = v.deep_unpack();
                    if (!owner) this.players.delete(name);
                }
            ),
            bus.signal_subscribe(
                null,
                'io.github.yberudev.Yubi',
                'Do',
                '/io/github/yberudev/Yubi',
                null,
                Gio.DBusSignalFlags.NONE,
                (c, sender, p, i, s, v) => {
                    try {
                        const [cmd, text, who] = v.deep_unpack();
                        if ((who || 'yubi') === this.id) this.onDo(String(cmd), String(text || ''));
                    } catch (e) {
                        oops(e);
                    }
                }
            ),
        ];
        // was music already playing when she arrived?
        const call = (dest, path, iface, method, args, cb) =>
            bus.call(dest, path, iface, method, args, null, Gio.DBusCallFlags.NONE, 2000, null, (o, r) => {
                try {
                    const v = bus.call_finish(r);
                    if (this.subs) cb(v.deep_unpack());
                } catch {
                    /* that player is gone */
                }
            });
        const DB = ['org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus'];
        call(...DB, 'ListNames', null, ([names]) =>
            names
                .filter(n => n.startsWith('org.mpris.MediaPlayer2.'))
                .forEach(n =>
                    call(...DB, 'GetNameOwner', new GLib.Variant('(s)', [n]), ([owner]) =>
                        call(
                            n,
                            '/org/mpris/MediaPlayer2',
                            'org.freedesktop.DBus.Properties',
                            'Get',
                            new GLib.Variant('(ss)', ['org.mpris.MediaPlayer2.Player', 'PlaybackStatus']),
                            ([st]) => this.onMusic(owner, st.deep_unpack())
                        )
                    )
                )
        );
    }

    // keeps a reaction for when the rabbit is free (if that takes longer than ttl, it is forgotten)
    want(fn, ttl = 5000) {
        if (this.scripted) return; // in the middle of a scene for two
        this.wish = { fn, exp: nowMs() + ttl };
        this.hops = 0; // ends the current series of hops
        this.schedule(1);
    }

    onOpened(w) {
        const cls = classOf(w);
        if (IGNORE.test(cls.trim()) || !windows().includes(w) || w.get_window_type() !== Meta.WindowType.NORMAL) return;
        worldChanged();
        const there = () => this.ground && this.ground.win === w;
        if (TERMINAL.test(cls) && this.energy >= POWER_COST(1) + 12) {
            this.want(() => {
                if (!there()) this.flyTo(w);
            });
            return;
        }
        this.want(() => {
            const jumped = there() || this.act('window', true, w);
            this.remark(w);
            if (!jumped && this.state !== 'fly') this.act('alert');
        });
    }

    // comments on an app
    remark(w) {
        const t = nowMs();
        const known = APPS.find(([re]) => re.test(classOf(w)));
        if (t - this.lastApp <= APP_SAY_GAP_MS) return;
        this.lastApp = t;
        let name = '';
        if (!known)
            try {
                name = Cinnamon.WindowTracker.get_default().get_window_app(w).get_name();
            } catch {
                /* unknown program: no comment */
            }
        if (known || name) this.say(known ? pick(known[1]) : _('Ooh, %s!').format(name.slice(0, 24)));
    }

    onMusic(who, status) {
        if (status !== 'Playing') {
            this.players.delete(who);
            return;
        }
        const first = !this.players.size;
        this.players.add(who);
        if (first) this.want(() => this.act('dance'));
    }

    // She types along with you in a terminal, but never sees the keys: the idle monitor only tells that something was
    // touched, and if the mouse did not move, it was the keyboard. Touched again right away is a touchpad scrolling
    watchTyping() {
        const w = global.display.focus_window;
        const where = () => global.get_pointer().slice(0, 2).join();
        const at = where();
        const t = nowMs();
        this.unwatchTyping();
        if (!this.char.main || !this.idle || this.hidden || !w || !TERMINAL.test(classOf(w))) return;
        this.typeId = this.idle.add_user_active_watch(() => {
            const still = where() === at;
            const twice = nowMs() - t <= 16;
            this.typeId = 0;
            if (still && !twice) this.onKey();
            this.later(still && twice ? 40 : 100, () => this.watchTyping());
        });
    }
    unwatchTyping() {
        if (this.typeId) {
            this.idle.remove_watch(this.typeId);
            this.typeId = 0;
        }
    }

    // one key pressed in a terminal
    onKey() {
        const t = nowMs();
        this.nkeys++;
        this.lastKey = t;
        this.keys.push(t);
        while (this.keys.length && t - this.keys[0] > TYPE_WINDOW_MS) this.keys.shift();
        if (
            ['idle', 'walk', 'gesture'].includes(this.state) &&
            this.ground &&
            !this.form &&
            this.keys.length >= TYPE_KEYS
        )
            this.set('type');
        if (this.state === 'type' || (this.state === 'fly' && this.keys.length >= TYPE_KEYS)) this.schedule(1);
    }

    // requests from the terminal: the `yubi` command and how your own commands went (terminal.bash)
    onDo(cmd, text) {
        text = text.replace(/\s+/g, ' ').trim().slice(0, 60);
        if (cmd === 'show') {
            if (!this.wanted) this.toggle();
            return;
        }
        if (cmd === 'sound') {
            // on, off or, on its own, the other way around
            const on = (this.kit.settings.fightSound =
                text === 'on' || (text !== 'off' && !this.kit.settings.fightSound));
            if (!on && this.duo.battle) this.duo.battle.sound.kill();
            this.say(on ? _('Fight sounds on!') : _('Shhh... silent fights.'), 1800);
        }
        if (!this.wanted) return;
        if (cmd === 'hide') {
            this.toggle();
            return;
        }
        if (['kiss', 'hug', 'fight', 'nap', 'tag', 'duet'].includes(cmd)) {
            if (this.duo) this.duo.play(cmd === 'duet' ? 'dance' : cmd, true);
            return;
        }
        const act = { carrot: 'eat', jump: 'hop', wave: 'hi' }[cmd] || cmd;
        const acts = [
            'eat',
            'pet',
            'hop',
            'window',
            'sleep',
            'dance',
            'look',
            'walk',
            'run',
            'down',
            'hi',
            'sit',
            'wash',
            'scratch',
            'stretch',
            'twirl',
            'dig',
            'flower',
            'train',
            'work',
        ];
        const talk = (line, mood) =>
            this.want(() => {
                if (mood) this.act(mood, true);
                this.say(line, 3200);
            });
        if (acts.includes(act))
            this.want(() => {
                if (!this.act(act) && !(act === 'sit' && this.act('loaf'))) this.say(_("Can't do that here!"), 1300);
            });
        else if (cmd === 'say') {
            if (text) this.want(() => this.say(text, 2500 + text.length * 60));
        } else if (cmd === 'hello') talk(this.char.hello, 'pet');
        else if (cmd === 'error') {
            talk(
                text === '127'
                    ? _('What command is that?')
                    : pick([_('Ouch! An error...'), _('Try again!'), _('Error %s... you got this!').format(text)]),
                'sad'
            );
            if (this.duo) this.duo.comfort();
        } else if (cmd === 'done') talk(_('Done! (%s)').format(text), this.state === 'fly' ? 'pet' : 'cheer');
        else if (cmd === 'commit' || cmd === 'push')
            this.want(() => {
                this.power(this.form + 1);
                this.say(cmd === 'push' ? _('Pushed!') : _('Nice commit!'), 1400);
            });
        else if (cmd === 'fly')
            this.want(() => {
                if (this.state === 'fly') this.trick();
                else if (this.form) this.takeoff();
                else this.power(1);
            });
        else if (cmd === 'land')
            this.want(() => {
                if (this.state === 'fly') this.flyLand();
            });
        else if (cmd === 'blast')
            this.want(() => {
                if (this.state === 'fly') this.trick('blast');
                else this.say(_('Only while flying!'));
            });
        else if (cmd === 'clones') this.want(() => this.clones());
        else if (cmd === 'normal') this.want(() => this.revert(_('Phew...')));
        else if (cmd === 'power') {
            const n = text === 'max' ? this.sheet.forms.length : text === '' ? this.form + 1 : parseInt(text);
            if (n >= 1 && (text === '' || n <= this.sheet.forms.length)) this.want(() => this.power(n));
        }
    }

    // ---------- platforms ----------
    platforms() {
        const t = nowMs();
        const m = this.mon();
        if (!world.list || t - world.t > 250) {
            const wins = windows();
            const rects = wins.map(frame);
            world.t = t;
            world.list = wins
                .map((win, i) => ({
                    win,
                    x: rects[i].x,
                    r: ledge(win, rects[i], m, this.h),
                    above: rects.slice(i + 1),
                }))
                .filter(p => p.r.y - this.h >= m.y && p.r.y < this.bottom() - 20 && p.r.width > this.w);
        }
        return world.list;
    }

    holds(p, x) {
        // does the top of the window exist, and is it in sight, at this x?
        const { r, above } = p;
        return (
            x >= r.x &&
            x <= r.x + r.width &&
            !above.some(o => x >= o.x && x <= o.x + o.width && r.y >= o.y && r.y <= o.y + o.height)
        );
    }

    // ---------- drawing ----------
    picture(name, look = this.look, dir = this.dir) {
        const key = `${look}/${name}/${dir > 0 ? 0 : 1}`;
        if (!this.tex[key]) {
            const f = look ? this.sheet.forms[look - 1] : { set: 'base' };
            const set = this.sheet.sets[f.set];
            this.tex[key] = texture(set[name] || set[LIKE[name]] || set.stand, this.palette(look), dir < 0);
        }
        return this.tex[key];
    }

    show(name) {
        const t = name[0] === '-' ? this.picture(name.slice(1), this.look, -this.dir) : this.picture(name);
        if (t !== this.shown) {
            this.shown = t;
            this.sprite.set_content(t);
        }
    }

    palette(form) {
        const f = this.sheet.forms[form - 1];
        const base = this.sheet.palette;
        return f ? Object.assign({}, base, { h: f.h, j: f.j, q: f.q, e: f.e }, f.body) : base;
    }

    // effect colors: those of the form, or its own when normal
    get colors() {
        return (
            this.sheet.forms[this.form - 1] ||
            (this.char.main
                ? { auraOut: '#F28C28', auraIn: '#FFD9A0', q: '#4A3228' }
                : { auraOut: '#4FB4F5', auraIn: '#CFEFFF', q: '#2B3046' })
        );
    }

    // an effect in its colors
    effect(name, o) {
        return this.fx.add({ strip: this.fx.strip(name, this.colors), ...o });
    }

    // ---------- transformations ----------
    power(n, quiet, ms = CHARGE_MS) {
        const max = this.sheet.forms.length;
        if (!['fly', 'duo'].includes(this.state) && (this.state === 'held' || !this.ground)) return false;
        if (n > max) {
            this.say(_("I'm already maxed out!"));
            return false;
        }
        if (n <= 0) {
            this.revert(_('Phew...'));
            return true;
        }
        if (n < this.form) {
            this.setForm(n);
            this.say(this.char.forms[n - 1]);
            return true;
        }
        if (!this.scripted) {
            // not enough energy for that level: goes as high as it can
            while (n > this.form && this.energy < POWER_COST(n) + 12) n--;
            if (n <= this.form) {
                this.near = null;
                this.say(pick([_('No energy... carrot?'), _('I need a rest!')]));
                return false;
            }
            this.energy -= POWER_COST(n);
        }
        this.target = n;
        this.set('charge', ms);
        this.tilt(0, 0);
        const f = this.sheet.forms[n - 1];
        this.sucking = this.fx.add({
            strip: this.fx.strip('suck', f),
            x: this.x,
            y: this.y - 30,
            ms,
            loop: 55,
            z: 1.7,
            o: [90, 255],
            f: q => {
                q.x = this.x;
                q.y = this.y - 30;
            },
        });
        if (!quiet && this.kit.settings.powerSound) this.kit.sounds.powerUp();
        return true;
    }

    tickCharge(t) {
        const k = clamp((t - this.t0) / (this.until - this.t0), 0, 1);
        const f = this.sheet.forms[this.target - 1];
        // in the second half the hair flickers between the old form and the new one, more and more
        this.look = k > 0.45 && Math.sin(t / (60 - 25 * k)) > 1 - 2 * k ? this.target : this.form;
        this.show(this.target >= this.char.dodge ? 'blink' : 'power');
        this.jig = (Math.floor(t / 40) % 2 ? 1 : -1) * Math.ceil(3 * k);
        this.drawAura(this.target, t * (1 + k), 40 + 215 * k * (0.75 + 0.25 * Math.sin(t / 45)));
        if (t >= this.until) {
            this.fx.drop(this.sucking);
            this.setForm(this.target);
            this.set(this.scripted ? 'duo' : 'pose', 1100);
            this.pic = 'stand';
            this.burst(this.form);
            this.say(this.char.forms[this.form - 1], 2200);
            this.flash(f.auraOut);
        }
        return STEP;
    }

    // quick full-screen flash in the color of the aura
    flash(color, strength = 75) {
        const m = this.mon();
        this.fx.add({
            tex: this.fx.dot(color),
            x: m.x + m.width / 2,
            y: m.y + m.height / 2,
            w: m.width,
            h: m.height,
            ms: 330,
            o: [strength, 0],
            back: true,
        });
    }

    setForm(n) {
        this.form = this.look = n;
        this.warned = false;
        this.jig = 0;
        if (!n) {
            this.auraOn(false);
            this.tilt(0, 0);
        }
        this.schedule(1);
    }

    auraOn(v) {
        if (v !== this.auraShown) {
            this.auraShown = v;
            this.aura.visible = v;
            if (!v) this.tailOn(false);
        }
    }

    // uses and recovers energy; at zero, the transformation ends
    tickEnergy(t) {
        const dt = clamp((t - this.energyAt) / 1000, 0, 600);
        this.energyAt = t;
        if (this.form && !this.scripted) this.energy -= dt * (drain(this.form) + (this.state === 'fly' ? 0.25 : 0));
        else if (!this.form && this.state !== 'charge')
            this.energy += dt * (this.state === 'sleep' ? REGEN_SLEEP : REGEN);
        this.energy = clamp(this.energy, 0, 100);
        if (this.form && !this.scripted) {
            if (this.energy <= 0 && this.state !== 'held') this.exhausted();
            else if (this.energy < 20 && !this.warned) {
                this.warned = true;
                this.say(_('Running out of energy...'));
            }
        }
        const on = !this.scripted && (this.form > 0 || t < this.tiredUntil || this.state === 'eat');
        if (on !== this.barOn) {
            this.barOn = on;
            this.bar.visible = on;
            this.moved = true;
        }
        if (!on) return;
        const w = Math.round((42 * this.energy) / 100);
        const c = this.energy > 50 ? '#7BE05A' : this.energy > 20 ? '#FFC83D' : '#E8505B';
        if (w !== this.barW) {
            this.barW = w;
            this.barFill.scale_x = w / 42;
        }
        if (c !== this.barColor) {
            this.barColor = c;
            this.barFill.background_color = colorOf(c);
        }
    }

    exhausted() {
        this.tiredUntil = nowMs() + 9000;
        this.revert(_('Out of energy...'));
    }

    revert(line) {
        if (!this.form) return;
        this.setForm(0);
        if (this.ground) this.rest();
        else if (this.state !== 'held') this.leave(this.vx * 0.5, 0);
        if (line) this.say(line, 1600);
    }

    // landed: the transformation is no longer needed. The aura fades, the hair flickers between both forms and the
    // rabbit shakes itself
    calm() {
        this.set('calm', CALM_MS);
    }
    tickCalm(t) {
        const k = clamp((t - this.t0) / CALM_MS, 0, 1);
        this.look = k > 0.3 && Math.sin(t / (38 + 20 * k)) > 1 - 2 * k ? 0 : this.form;
        this.show('blink');
        this.drawAura(this.form, t, 215 * (1 - k));
        if (k < 1) return STEP;
        const f = this.colors;
        for (let i = 0; i < 8; i++) {
            const x = this.x + rnd(-24, 24);
            const y = this.y - rnd(8, 60);
            this.fx.add({
                tex: this.fx.dot(i % 2 ? f.auraOut : f.auraIn),
                w: 6,
                h: 6,
                x,
                y,
                to: [x + rnd(-14, 14), y - rnd(30, 70)],
                ms: rnd(420, 760),
                o: [255, 0],
                every: 66,
                extra: true,
            });
        }
        this.setForm(0);
        this.act('shake');
        return STEP;
    }

    drawAura(form, t, opacity) {
        const k = Math.floor(t / AURA_MS) % 4;
        const key = form * 4 + k;
        if (!this.auraTex[key]) {
            const f = this.sheet.forms[form - 1];
            this.auraTex[key] = texture(
                this.sheet.aura.sets[f.aura][k],
                { A: f.auraOut + '90', B: f.auraIn + '4A', T: f.h, S: f.j, O: '#15151F' },
                false
            );
        }
        if (this.auraKey !== key) {
            this.auraKey = key;
            this.aura.set_content(this.auraTex[key]);
        }
        opacity = Math.round(opacity);
        if (opacity !== this.auraO) {
            this.auraO = opacity;
            this.aura.opacity = opacity;
        }
        this.auraOn(true);
    }

    // a zigzag spark, in pixels, beside the rabbit
    spark() {
        const s = this.fx.strip('bolt', this.colors);
        this.fx.add({
            tex: s.at(Math.floor(rnd(0, s.n))),
            w: s.w * SCALE,
            h: s.h * SCALE,
            x: this.x + pick([-1, 1]) * rnd(20, 34),
            y: this.y - rnd(0.3, 0.9) * this.h,
            ms: 150,
            extra: true,
        });
    }

    // shock waves and shards in its colors
    burst(form, x = this.x, y = this.y - this.h * 0.45, size = 1, delay = 0) {
        const f = this.sheet.forms[form - 1] || this.colors;
        const S = n => this.fx.strip(n, f);
        this.fx.add({ strip: S('boom'), x, y, z: 1.15 * size, ms: 420, delay });
        this.fx.add({ strip: S('ring'), x, y, z: 2.2 * size, ms: 330, delay: delay + 60 });
        if (size >= 1) this.fx.add({ strip: S('ring'), x, y, z: 3 * size, ms: 420, delay: delay + 150, extra: true });
        for (let i = 0; i < 7; i++) {
            const a = rnd(0, 2 * Math.PI);
            const r = rnd(70, 160) * size;
            this.fx.add({
                tex: this.fx.dot(i % 2 ? f.auraOut : f.auraIn),
                w: 6,
                h: 6,
                x,
                y,
                to: [x + Math.cos(a) * r, y + Math.sin(a) * r],
                ms: rnd(320, 560),
                delay,
                every: 66,
                extra: true,
            });
        }
    }

    // image left behind when it dodges, teleports or moves very fast
    ghost(o = 170, ms = 300) {
        this.fx.add({
            tex: this.shown,
            w: this.w,
            h: this.h,
            x: this.px + this.w / 2,
            y: this.py + this.h / 2,
            r: this.rb ? [this.rb, this.rb] : null,
            ms,
            o: [o, 0],
            every: 66,
            back: true,
            extra: true,
        });
    }

    // energy trail: pixels dropped along the way and, at high speed, a comet tail
    trail(t, speed) {
        this.tailOn(speed > 430);
        if (t < this.trailAt || speed < 110) return;
        this.trailAt = t + (speed > 430 ? 66 : 99);
        const f = this.colors;
        const z = pick([5, 6, 8]);
        const x = this.x + rnd(-14, 14);
        const y = this.y - this.h * rnd(0.2, 0.7);
        this.fx.add({
            tex: this.fx.dot(Math.random() < 0.6 ? f.auraOut : f.auraIn),
            w: z,
            h: z,
            x,
            y,
            ms: rnd(400, 700),
            o: [255, 30],
            every: 132,
            back: true,
            extra: true,
        });
    }

    tailOn(v) {
        if (v === !!this.tail) return;
        if (!v) {
            this.fx.drop(this.tail);
            this.tail = null;
            return;
        }
        this.tail = this.effect('streak', {
            x: this.x,
            y: this.y,
            ms: Infinity,
            loop: 66,
            z: 1.25,
            back: true,
            f: q => {
                const a = ((this.rh || 0) * Math.PI) / 180;
                const r = q.w * 0.42; // the tail stays behind the movement
                q.r = this.rh || 0;
                q.x = this.x - Math.cos(a) * r;
                q.y = this.y - this.h * 0.45 - Math.sin(a) * r;
            },
        });
    }

    // tilts the body and points the flames of the aura backwards (degrees)
    tilt(body, flame) {
        if (Math.abs(body - (this.rb || 0)) > 1 || (!body && this.rb)) {
            this.rb = body;
            this.sprite.rotation_angle_z = body;
        }
        if (Math.abs(flame - (this.rf || 0)) > 1 || (!flame && this.rf)) {
            this.rf = flame;
            this.aura.rotation_angle_z = flame;
        }
    }

    // ---------- flight ----------
    takeoff() {
        if (!this.form) return;
        const y = this.y;
        const w = this.near;
        this.near = null;
        this.ground = null;
        this.set('fly');
        this.flyEnd = nowMs() + rnd(...(w ? VISIT_MS : FLY_MS));
        this.trailAt = 0;
        this.pose = null;
        this.vx = 0;
        this.vy = -260;
        this.fx.add({ strip: this.fx.strip('floor'), x: this.x, y: y - 34, ms: 460, back: true });
        if (w) this.flyBeside(w);
        else this.flyGo(this.x + rnd(-120, 120), y - rnd(160, 300));
    }

    // transforms if needed and flies to the window; lands shortly after
    flyTo(win) {
        if (this.state === 'fly') {
            this.flyEnd = Math.min(this.flyEnd, nowMs() + rnd(...VISIT_MS));
            this.flyBeside(win);
            return;
        }
        this.near = win;
        if (this.form) this.takeoff();
        else this.power(1);
    }

    flyMode(mode, ms = 0) {
        this.fly = { mode, t0: nowMs(), ms };
        this.schedule(1);
    }
    flyGo(x, y) {
        const m = this.mon();
        this.flyMode('go', 4000);
        this.fly.x = clamp(x, m.x + 45, m.x + m.width - 45);
        this.fly.y = clamp(y, m.y + this.h + 40, this.floorY() - 8);
    }

    // flies above a window and lands: on the nearest spot or, if that is covered, on any other
    flyOnto(p) {
        const m = this.mon();
        const a = Math.max(p.r.x, m.x) + 40;
        const b = Math.min(p.r.x + p.r.width, m.x + m.width) - 40;
        for (let i = 0; i < 8 && a < b; i++) {
            const x = i ? rnd(a, b) : clamp(this.x, a, b);
            if (this.holds(p, x)) {
                this.flyMode('perch', 5000);
                this.fly.win = p.win;
                this.fly.dx = x - p.x;
                return true;
            }
        }
        return false;
    }

    // ends the flight: on top of the terminal, if there is one in sight with room above it; otherwise, on the floor
    flyLand() {
        if (!this.platforms().some(p => TERMINAL.test(classOf(p.win)) && this.flyOnto(p))) this.flyMode('land');
    }

    flyBeside(win) {
        const m = this.mon();
        const w = windows().includes(win) ? frame(win) : null;
        if (!w) {
            this.flyRoam();
            return;
        }
        const right = w.x + w.width + 48;
        const left = w.x - 48;
        const mid = clamp(w.y + w.height * 0.4, m.y + 140, this.floorY() - 40);
        const spots = [];
        if (w.y - this.h > m.y + 30)
            spots.push([clamp(this.x, w.x + 60, Math.max(w.x + 60, w.x + w.width - 160)), w.y - 14]);
        if (right < m.x + m.width - 40) spots.push([right, mid]);
        if (left > m.x + 40) spots.push([left, mid]);
        // maximized: stays in the top right corner
        const [x, y] = spots.length
            ? spots.sort(
                  (a, b) => Math.hypot(a[0] - this.x, a[1] - this.y) - Math.hypot(b[0] - this.x, b[1] - this.y)
              )[0]
            : [m.x + m.width - 60, m.y + 150];
        if (Math.hypot(x - this.x, y - this.y) > 14) this.flyGo(x, y);
        else this.flyMode('hover', 1500);
    }

    flyRoam() {
        // any point, preferably outside the terminal
        const m = this.mon();
        const terms = windows()
            .filter(w => TERMINAL.test(classOf(w)))
            .map(frame);
        let x;
        let y;
        for (let i = 0; i < 12; i++) {
            x = rnd(m.x + 60, m.x + m.width - 60);
            y = rnd(m.y + 130, this.floorY() - 40);
            if (!terms.some(r => x > r.x - 30 && x < r.x + r.width + 30 && y > r.y && y < r.y + r.height + this.h))
                break;
        }
        this.flyGo(x, y);
    }

    trick(kind = pick(this.char.tricks)) {
        if (this.energy < COST[kind] + 4) kind = 'loop';
        this.energy -= COST[kind];
        if (kind === 'clones') {
            this.flyMode('hover', 2600);
            this.makeClones(3);
            return;
        }
        const m = this.mon();
        const x0 = this.x;
        const y0 = this.y;
        const s = this.dir;
        if (kind === 'blast') {
            this.flyMode('blast', 1100);
            this.fly.fired = false;
            this.effect('suck', { x: x0, y: y0 - 30, ms: 600, loop: 55, z: 1.4 });
            return;
        }
        let f;
        let ms;
        if (kind === 'loop') {
            const R = rnd(55, 90);
            ms = 950;
            f = p => {
                const a = p * 2 * Math.PI;
                return [x0 + s * R * Math.sin(a), y0 - R * (1 - Math.cos(a))];
            };
        } else if (kind === 'eight') {
            ms = 2400;
            f = p => {
                const a = p * 2 * Math.PI;
                return [x0 + s * 170 * Math.sin(a), y0 - 60 * Math.sin(2 * a)];
            };
        } else if (kind === 'spiral') {
            ms = 2000;
            f = p => {
                const a = p * 6 * Math.PI;
                const R = 85 * Math.sin(p * Math.PI);
                return [x0 + s * R * Math.sin(a), y0 + R * 0.6 * Math.cos(a) - R * 0.6];
            };
        } else {
            // dash: leaves through one side of the screen and comes back through the other
            ms = 1100;
            const W = m.width + 160;
            f = p => {
                const e = p < 0.5 ? 2 * p * p : 1 - 2 * (1 - p) * (1 - p);
                return [m.x - 80 + ((((x0 - m.x + 80 + s * W * e) % W) + W) % W), y0];
            };
            this.effect('sonic', { x: x0, y: y0 - 30, ms: 260, back: true });
        }
        this.flyMode('path', ms);
        this.fly.f = f;
        this.fly.dash = kind === 'dash';
    }

    // ---------- ninja clones ----------
    smoke(x, y, size = 1) {
        this.fx.add({ strip: this.fx.strip('puff'), x, y, z: 1.1 * size, ms: 380 });
    }

    // returns the clones; with ms = Infinity they stay until someone pops them
    makeClones(n, ms = 2400) {
        this.say(n > 1 ? _('Ninja Clones!') : _('Clone!'), 1500);
        const m = this.mon();
        const list = [];
        for (let i = 0; i < n; i++) {
            const side = i % 2 ? 1 : -1;
            const x = clamp(this.x + side * 62 * (1 + Math.floor(i / 2)), m.x + 30, m.x + m.width - 30);
            const y0 = this.y - this.h / 2;
            const high = rnd(16, 34);
            this.smoke(x, y0);
            list.push(
                this.fx.add({
                    tex: this.shown,
                    x,
                    y: y0,
                    w: this.w,
                    h: this.h,
                    ms: ms + i * 160,
                    back: true,
                    f: (q, k, t) => {
                        q.y = y0 - high * Math.abs(Math.sin((t - q.t0) / 122));
                    },
                    end: () => this.smoke(x, y0),
                })
            );
        }
        return list;
    }

    clones() {
        if (this.id !== 'kaji') {
            this.say(_("That's Kaji's thing!"));
            return;
        }
        if (this.energy < COST.clones + 4) {
            this.say(_('No energy...'));
            return;
        }
        this.energy -= COST.clones;
        this.show('happy');
        this.makeClones(4, 2600);
        if (this.ground) this.set('pet', 2600);
    }

    // ---------- ranged attack: energy carrot (Yubi) or spiral orb (Kaji) ----------
    shot(x, y, o) {
        const orb = this.char.shot === 'orb';
        return this.fx.add({ strip: this.fx.strip(this.char.shot), x, y, loop: 50, flip: !orb && this.dir > 0, ...o });
    }

    blast() {
        const m = this.mon();
        const cy = this.y - this.h * 0.45;
        const d = this.dir;
        const form = this.form;
        const tx = clamp(this.x + d * rnd(380, 560), m.x + 90, m.x + m.width - 90);
        const ty = clamp(cy - rnd(40, 160), m.y + 90, this.floorY() - 60);
        this.shot(this.x + d * 34, cy, {
            z: this.char.shot === 'orb' ? 1 : 1.7,
            to: [tx, ty],
            ease: 'in',
            ms: 600,
            end: () => {
                this.burst(form, tx, ty, 0.9);
                this.burst(form, tx + rnd(-70, 70), ty + rnd(-50, 40), 0.6, 170);
                this.burst(form, tx + rnd(-90, 90), ty + rnd(-60, 50), 0.5, 330);
            },
        });
    }

    // what it does in the air when asked for an action
    flyAct(what, target) {
        const t = nowMs();
        if (what === 'window') {
            return this.platforms()
                .filter(q => !target || q.win === target)
                .sort(() => Math.random() - 0.5)
                .some(q => this.flyOnto(q));
        }
        if (what === 'hop' || what === 'look') {
            this.trick();
            return true;
        }
        if (what === 'sleep') {
            this.flyLand();
            return true;
        }
        const ms = { pet: 1100, eat: 2600, dance: DANCE_MS, sad: 2600 }[what];
        if (!ms) return false;
        this.pose = { what, t0: t, until: t + ms };
        if (what === 'eat') this.energy = Math.min(100, this.energy + CARROT_ENERGY);
        if (what === 'pet') {
            this.hearts(3);
            this.say(pick(this.char.pet), 1500);
        }
        return true;
    }

    flyNext(t) {
        const r = Math.random();
        if (t > this.flyEnd || this.awayMs() > SLEEP_AFTER_MS) this.flyLand();
        else if (r < 0.45) this.flyRoam();
        else this.trick();
    }

    tickFly(t, dt) {
        const m = this.mon();
        const ox = this.x;
        const oy = this.y;
        if (this.wish) {
            const w = this.wish;
            this.wish = null;
            if (t < w.exp) w.fn();
            if (this.state !== 'fly') return STEP;
        }
        this.maybeDodge(t);
        let typing = false;
        if (t - this.lastKey < TYPE_STOP_MS && this.keys.length >= TYPE_KEYS) {
            const focus = global.display.focus_window;
            typing = !!focus && TERMINAL.test(classOf(focus));
            if (typing && !this.typing) this.flyBeside(focus);
        }
        this.typing = typing;
        const F = this.fly;
        const el = t - F.t0;
        const bob = Math.sin(t / 330) * 14;

        if (F.mode === 'path') {
            const k = Math.min(1, el / F.ms);
            [this.x, this.y] = F.f(F.dash ? k : k * k * (3 - 2 * k));
            this.y = clamp(this.y, m.y + this.h, this.floorY());
            if (!F.dash) this.x = clamp(this.x, m.x + 30, m.x + m.width - 30);
            if (k >= 1) {
                this.vx = this.vy = 0;
                this.flyMode('hover', rnd(900, 2600));
            }
        } else {
            let tx = this.x;
            let ty = this.y;
            let edge = 0;
            if (F.mode === 'go') {
                tx = F.x;
                ty = F.y;
            } else if (F.mode === 'land') {
                ty = this.floorY() + 30;
            } else if (F.mode === 'perch') {
                // follows the window, even if it moves; gives up when it no longer can
                const p = this.platforms().find(q => q.win === F.win);
                if (!p || el > F.ms || !this.holds(p, p.x + F.dx)) {
                    this.flyMode(t > this.flyEnd ? 'land' : 'hover', 900);
                    return STEP;
                }
                tx = p.x + F.dx;
                edge = p.r.y;
                ty = Math.max(m.y + this.h, edge - 22);
            }
            const max = 260 + 45 * this.form;
            const go = F.mode !== 'hover' && F.mode !== 'blast';
            const ax = go ? (tx - this.x) * 9 : 0;
            const ay = go ? (ty - this.y) * 9 : bob * 6;
            this.vx += (ax - this.vx * 4.5) * dt;
            this.vy += (ay - this.vy * 4.5) * dt;
            const sp = Math.hypot(this.vx, this.vy);
            if (sp > max) {
                this.vx *= max / sp;
                this.vy *= max / sp;
            }
            this.x = clamp(this.x + this.vx * dt, m.x + 30, m.x + m.width - 30);
            this.y = clamp(this.y + this.vy * dt, m.y + this.h, this.floorY());
            if (F.mode === 'go' && (Math.hypot(tx - this.x, ty - this.y) < 16 || el > F.ms))
                this.flyMode('hover', rnd(900, 2600));
            else if (F.mode === 'perch' && Math.abs(tx - this.x) < 12 && this.y <= Math.min(ty + 10, edge + 1)) {
                // already above it: lets go
                this.tilt(0, 0);
                this.leave(0, 0);
                if (TERMINAL.test(classOf(F.win))) this.remark(F.win);
                return STEP;
            } else if (F.mode === 'land' && this.y >= this.floorY() - 2) {
                this.tilt(0, 0);
                this.ground = { win: null, y: this.floorY() };
                this.y = this.floorY();
                this.vx = this.vy = 0;
                this.landed(160);
                return STEP;
            } else if (F.mode === 'blast') {
                if (!F.fired && el > 600) {
                    F.fired = true;
                    this.vx = -this.dir * 160;
                    this.blast();
                    if (Math.random() < 0.5) this.say(this.char.shotLine, 1100);
                }
                if (el > F.ms) this.flyMode('hover', 1200);
            } else if (F.mode === 'hover' && el > F.ms && !typing && !this.pose) this.flyNext(t);
        }

        const dx = this.x - ox;
        const dy = this.y - oy;
        const wrap = Math.abs(dx) > 400;
        const speed = wrap ? 900 : Math.hypot(dx, dy) / Math.max(dt, 0.001);
        if (Math.abs(dx) > 1.2 && !wrap && !typing) this.dir = dx > 0 ? 1 : -1;
        if (F.dash && t > this.ghostAt) {
            this.ghostAt = t + 60;
            this.ghost();
        }
        if (!wrap) this.lean(dx, dy, speed, F.mode === 'path' && !F.dash ? 1 : 0.5);
        this.trail(t, speed);
        const P = this.pose;
        if (P && t > P.until) this.pose = null;
        if (typing) this.show(this.nkeys % 2 ? 'type1' : 'type2');
        else if (P) {
            const k = (t - P.t0) / (P.until - P.t0);
            this.show(
                P.what === 'pet'
                    ? 'happy'
                    : P.what === 'sad'
                      ? Math.floor(t / 450) % 2
                          ? 'sad2'
                          : 'sad1'
                      : P.what === 'eat'
                        ? k < 0.33
                            ? 'eat1'
                            : k < 0.66
                              ? 'eat2'
                              : k < 0.92
                                ? 'eat3'
                                : 'happy'
                        : Math.floor(t / BEAT_MS) % 2
                          ? 'dance2'
                          : 'dance1'
            );
            if (P.what === 'dance') this.sing(t);
        } else if (F.mode === 'blast') this.show(F.fired ? 'happy' : 'shoot');
        else this.show(speed > 90 ? 'leap' : t % 3400 < 210 ? 'blink' : 'stand');
        return speed > 60 || F.mode !== 'hover' ? STEP : until(t, 66); // when hovering, half the frames are enough
    }

    // body and flames aligned with the movement, smoothly
    lean(dx, dy, speed, amount) {
        const near = (a, b) => ((((a - b + 540) % 360) + 360) % 360) - 180;
        const w = clamp((speed - 60) / 260, 0, 1);
        const want = (Math.atan2(dy, dx) * 180) / Math.PI;
        if (w > 0) this.rh = want;
        const body = this.dir > 0 ? want : near(want - 180, 0);
        this.tilt(
            (this.rb || 0) + near(body * amount * w, this.rb || 0) * 0.45,
            (this.rf || 0) + near((want - 90) * w, this.rf || 0) * 0.45
        );
    }

    // ---------- scenes for two (run by the Duo class) ----------
    // the script changes `pic` (a pose, or a list that repeats every picMs) and gives routes with path()
    get pic() {
        return this._pic;
    }
    set pic(v) {
        this._pic = v;
        this.schedule(1);
    }

    // f(k) -> [x, y], with k from 0 to 1. o: ease, turn (looks where it is going), lean (tilts), spin (degrees),
    // trail (energy trail), ghosts (leaves images behind), pics (frames spread along the route)
    path(f, ms, o = {}) {
        this.finish();
        this.onFloor = false;
        this.mv = { f, ms, t0: this.kit.clock.now(), ...o, ease: EASE[o.ease || 'io'] };
        this.schedule(1);
    }

    finish() {
        // jumps to the end of the route
        const m = this.mv;
        if (!m) return;
        [this.x, this.y] = m.f(1);
        this.mv = null;
        if (m.lean || m.spin) this.tilt(0, 0);
        if (m.trail) this.tailOn(false);
        this.schedule(1);
    }

    tickDuo(t) {
        const m = this.mv;
        if (m) {
            const k = clamp((t - m.t0) / m.ms, 0, 1);
            const ox = this.x;
            const oy = this.y;
            [this.x, this.y] = m.f(m.ease(k));
            const dx = this.x - ox;
            const dy = this.y - oy;
            const speed = (Math.hypot(dx, dy) * 1000) / STEP;
            if (m.turn && Math.abs(dx) > 1.5) this.dir = dx > 0 ? 1 : -1;
            if (m.spin) this.tilt(m.spin * k, 0);
            else if (m.lean) this.lean(dx, dy, speed, m.lean);
            else if (speed > 60) this.rh = (Math.atan2(dy, dx) * 180) / Math.PI;
            if (m.ghosts && t > this.ghostAt) {
                this.ghostAt = t + 60;
                this.ghost(150, 260);
            }
            if (m.trail) this.trail(t, speed);
            if (k >= 1) this.finish();
        } else if (this.onFloor) this.y = this.floorY();
        if (this.shaking) this.jig = Math.round(rnd(-this.shaking, this.shaking));
        else this.jig = 0;
        const F = this._pic;
        const list = Array.isArray(F);
        const ms = this.picMs || 280;
        const now = this.mv && this.mv.pics;
        if (now) this.show(now[Math.min(now.length - 1, Math.floor(((t - m.t0) / m.ms) * now.length))]);
        else this.show(list ? F[Math.floor(t / ms) % F.length] : F);
        return this.mv || this.shaking ? STEP : list ? until(t, ms) : 1000;
    }

    // vanishes and reappears somewhere else (teleport)
    vanish() {
        this.ghost(200, 220);
        this.effect('lines', { x: this.x, y: this.y - 33, z: 0.8, ms: 120, r: [90, 90], extra: true });
        this.body(false);
    }
    appear(x, y, dir) {
        this.finish();
        this.x = x;
        this.y = y;
        if (dir) this.dir = dir;
        this.body(true);
        this.schedule(1);
    }
    body(v) {
        this.gone = !v;
        this.sprite.opacity = v ? 255 : 0;
        if (!v) this.auraOn(false);
    }

    acquire() {
        this.wish = null;
        this.hops = 0;
        this.pose = null;
        this.near = null;
        this.jump = null;
        this.mv = null;
        this.skip = null;
        this.turning = 0;
        this.tilt(0, 0);
        this.tailOn(false);
        this.jig = 0;
        this.shaking = 0;
        this.picMs = 0;
        this.vx = this.vy = 0;
        this.hush();
        this.onFloor = !!(this.ground && !this.ground.win);
        this.ground = null;
        this.unwatchWake();
        this.scripted = true;
        this.set('duo');
        this.pic = 'stand';
    }

    release() {
        if (!this.scripted) return;
        this.scripted = false;
        this.mv = null;
        this.jig = 0;
        this.shaking = 0;
        this.picMs = 0;
        this.tilt(0, 0);
        this.tailOn(false);
        this.body(true);
        this.schedule(1);
        if (this.state !== 'duo' && this.state !== 'charge') return;
        if (this.y >= this.floorY() - 2) {
            this.y = this.floorY();
            this.ground = { win: null, y: this.y };
            this.rest();
        } else if (this.form) {
            this.set('fly');
            this.flyEnd = nowMs() + 8000;
            this.trailAt = 0;
            this.flyMode('hover', 600);
        } else this.leave(0, 0);
    }

    // Instinct: dodges when the mouse comes at it fast
    maybeDodge(t) {
        if (this.form < this.char.dodge) return;
        const [px, py] = pointer();
        const [ox, oy] = this.ptr;
        this.ptr = [px, py];
        if (t < this.dodgeAt || !['idle', 'dance', 'type', 'fly'].includes(this.state)) return;
        const dx = px - this.x;
        const cy = this.y - this.h / 2;
        if (Math.hypot(px - ox, py - oy) < 12 || Math.abs(dx) > 75 || Math.abs(py - cy) > this.h * 0.8) return;
        this.dodgeAt = t + DODGE_GAP_MS;
        if (Math.random() > DODGE_CHANCE) return;
        const m = this.mon();
        const g = this.ground || {};
        const r = g.win ? frame(g.win) : m;
        const half = this.w / 2;
        const lo = Math.max(r.x, m.x) + half;
        const hi = Math.min(r.x + r.width, m.x + m.width) - half;
        const step = rnd(100, 150);
        const side = dx > 0 ? -1 : 1;
        const to = [this.x + side * step, this.x - side * step].find(x => x >= lo && x <= hi);
        if (to === undefined) return;
        this.ghost();
        this.x = to;
        this.dir = px > to ? 1 : -1;
        if (this.state === 'fly') this.flyMode('hover', 700);
        else this.set('idle', 900);
        this.place(true);
        if (Math.random() < 0.35) this.say(pick([_('Too slow!'), _('Almost!'), _('Hehe!')]), 900);
    }

    // puts everything in place; only touches what really changed
    place(force) {
        const x = Math.round(this.x - this.w / 2) + this.jig;
        const y = Math.round(this.y - this.h);
        if (x !== this.px || y !== this.py || this.moved) {
            this.moved = false;
            this.px = x;
            this.py = y;
            this.sprite.set_translation(x, y + this.sink, 0);
            this.aura.set_translation(Math.round(this.x - this.aw / 2), Math.round(this.y - this.ah), 0);
            if (this.barOn) this.bar.set_translation(Math.round(this.x - 23), y - (this.form ? 14 : 8), 0);
            if (this.bubble.visible) {
                const m = this.mon();
                const end = m.x + m.width - this.bw - 4;
                let bx = clamp(Math.round(this.x - this.bw / 2), m.x + 4, end);
                let by = y - this.bh + (this.state === 'sleep' ? 30 : this.barOn ? -18 : -4);
                if (by < m.y + 2) {
                    // against the top of the screen: the bubble goes to the side, without covering either face
                    const right = Math.round(this.x) + 26;
                    const left = right - 52 - this.bw;
                    const q = this.partner;
                    const d = q && !q.hidden && Math.abs(q.y - this.y) < this.h ? q.x - this.x : 0;
                    bx = right > end || (d > 0 && d < this.bw + 60 && left >= m.x + 4) ? left : right;
                    by = Math.max(m.y + 2, y + 6);
                }
                this.bubble.set_translation(bx, by, 0);
            }
        }
        const t = nowMs();
        const hx = Math.round(this.x - (13 * SCALE) / 2);
        if ((hx !== this.hx || y !== this.hy) && (force || t - this.lastHit > HIT_MS)) {
            this.hx = hx;
            this.hy = y;
            this.lastHit = t;
            this.hit.set_position(Math.round(hx * world.scale), Math.round(y * world.scale));
        }
    }

    say(text, ms = 2300) {
        this.bubble.write(text);
        this.bw = this.bubble.width;
        this.bh = this.bubble.height;
        this.bubble.show();
        this.bubbleUntil = nowMs() + ms;
        this.moved = true;
        this.schedule(1);
    }
    hush() {
        if (this.bubble.visible) this.bubble.hide();
    }

    // little things that float up and vanish; in big steps, like in old games
    floatUp(tex, w, h, dx, ms, every = 66, up = 46) {
        const x = this.x + dx + w / 2;
        const y = this.y - this.h * (this.state === 'sleep' ? 0.5 : 0.95);
        this.fx.add({ tex, w, h, x, y, to: [x + rnd(-10, 14), y - up], ms, o: [255, 40], every });
    }

    hearts(n) {
        for (let i = 0; i < n; i++) this.floatUp(this.heart, 14, 12, (i - (n - 1) / 2) * 18 - 7, rnd(800, 1300));
    }
    sing(t) {
        const b = Math.floor(t / (BEAT_MS * 3));
        if (b !== this.noteAt) {
            this.noteAt = b;
            this.floatUp(this.note, 15, 15, rnd(-34, 22), 1200, 150);
        }
    }

    // ---------- actions ----------
    set(state, ms = 0) {
        if (this.sink || this.jig) {
            this.sink = this.jig = 0;
            this.moved = true;
        }
        this.state = state;
        this.t0 = Math.max(this.kit.clock.now(), this.turning);
        this.until = this.t0 + ms;
        this.rev++;
        this.schedule(1);
    }
    rest() {
        this.set('idle', rnd(...IDLE_MS) * (world.onBat ? 2 : 1));
    }

    act(what, quiet, target) {
        if (this.state === 'fly') return this.flyAct(what, target);
        if (this.state === 'held' || !this.ground) return false;
        if (this.form && (GESTURES[what] || ['hop', 'walk', 'run', 'down'].includes(what))) {
            // sheds the transformation first
            this.calm();
            this.want(() => this.act(what, quiet, target));
            return true;
        }
        if (what === 'hop') {
            this.gait = Math.random() < 0.25 ? LEAP : HOP;
            this.hops = 1 + Math.floor(rnd(1, this.gait === LEAP ? 3 : 5));
            if (!quiet) this.turn(this.roomier());
            this.set('crouch', 110);
            this.jump = null;
        } else if (what === 'walk') {
            this.turn(this.roomier());
            this.set('walk', rnd(1600, 4400));
        } else if (what === 'run')
            return this.dash(target !== undefined ? target : this.x + this.roomier() * rnd(180, 520));
        else if (what === 'down') {
            // gets down from the window, passing in front of it
            if (!this.ground.win) return false;
            this.skip = this.ground.win;
            this.gait = HOP;
            this.hops = 1;
            this.jump = null;
            this.set('crouch', 330);
        } else if (what === 'window') {
            const c = this.platforms()
                .filter(p => p.win !== this.ground.win && (!target || p.win === target))
                .map(p => {
                    const m = this.mon();
                    const half = this.w / 2;
                    const x = clamp(
                        this.x + rnd(-160, 160),
                        Math.max(p.r.x, m.x) + half,
                        Math.min(p.r.x + p.r.width, m.x + m.width) - half
                    );
                    return { p, x };
                })
                .filter(o => (target || Math.abs(o.x - this.x) < MAX_JUMP_DX) && this.holds(o.p, o.x));
            if (!c.length) return false;
            const o = pick(c);
            this.jump = { x: o.x, y: o.p.r.y };
            this.hops = 0;
            this.turn(o.x >= this.x ? 1 : -1);
            if (this.form >= this.char.teleport) {
                this.jump = null;
                this.ghost();
                this.x = o.x;
                this.y = o.p.r.y;
                this.ground = { win: o.p.win, y: o.p.r.y, rx: o.p.x };
                this.landed(160);
                this.place(true);
                this.ghost();
            } else this.set('crouch', 330);
        } else if (what === 'sleep') {
            this.set('sleep');
            this.auto = false;
        } else if (what === 'eat') {
            this.set('eat', 2600);
            this.energy = Math.min(100, this.energy + CARROT_ENERGY);
            this.tiredUntil = 0;
        } else if (what === 'pet') {
            this.set('pet', 1170);
            this.hearts(3);
            if (!quiet) this.say(pick(this.char.pet), 1500);
        } else if (what === 'dance') this.set('dance', DANCE_MS);
        else if (what === 'sad') this.set('sad', 2600);
        else if (GESTURES[what]) {
            const G = GESTURES[what];
            if (G.ok && !G.ok(this)) return false;
            const f = G.f(this);
            this.set('gesture', f.length * G.ms);
            this.t0 = Math.ceil(this.t0 / STEP) * STEP; // in step with the other rabbit: one redraw serves both
            this.gest = { G, f, i: -1 };
            this.sink = G.sink || 0;
            this.moved = true;
            if (G.say && !quiet && Math.random() < 0.6) this.say(pick(G.say), 1700);
        } else return false;
        return true;
    }

    // changes sides; faces you for an instant instead of flipping abruptly
    turn(dir) {
        if (dir !== this.dir) {
            this.dir = dir;
            if (!this.form) this.turning = nowMs() + 70;
        }
    }

    // which side has more room (near the middle, either will do)
    roomier() {
        const m = this.mon();
        const r = this.ground && this.ground.win && this.plat ? this.plat.r : m;
        const k = (this.x - Math.max(r.x, m.x)) / Math.min(r.width, m.width);
        return Math.random() < clamp(1.25 - 1.5 * k, 0, 1) ? 1 : -1;
    }

    // runs to x without leaving its perch: Kaji like a ninja, Yubi in long hops
    dash(x) {
        const m = this.mon();
        const r = this.ground.win ? this.plat.r : m;
        const half = this.w / 2;
        x = clamp(x, Math.max(r.x, m.x) + half, Math.min(r.x + r.width, m.x + m.width) - half);
        const d = Math.abs(x - this.x);
        if (d < 90) return false;
        this.turn(x > this.x ? 1 : -1);
        if (this.char.main) {
            this.gait = DASH;
            this.hops = Math.max(1, Math.round(d / ((DASH.vx * 2 * DASH.vy) / GRAVITY)));
            this.jump = null;
            this.set('crouch', 110);
        } else {
            this.goal = x;
            this.set('run', (d / RUN_V) * 1000 + 400);
        }
        return true;
    }

    // dust at the feet and flying crumbs
    dust(n = 1) {
        for (const s of [-1, 1])
            for (let i = 0; i < n; i++)
                this.fx.add({
                    tex: this.fx.dot('#CFC4B4'),
                    w: 6,
                    h: 6,
                    x: this.x + s * 18,
                    y: this.y - 4,
                    to: [this.x + s * rnd(28, 34 + 14 * n), this.y - rnd(4, 9 + 8 * n)],
                    ms: 230 + 60 * n,
                    o: [210, 0],
                    every: 66,
                    extra: true,
                });
    }
    crumb() {
        const x = this.x + this.dir * 14;
        const y = this.y - 4;
        const dx = -this.dir * rnd(26, 62);
        const up = rnd(20, 44);
        this.fx.add({
            tex: this.fx.dot(pick(['#8A6A4A', '#6E5236'])),
            w: 6,
            h: 6,
            x,
            y,
            ms: 420,
            every: 66,
            extra: true,
            f: (q, k) => {
                q.x = x + dx * k;
                q.y = y - up * 4 * k * (1 - k);
            },
        });
    }

    // what it feels like doing next: each wish has a weight that depends on where it is and what is going on
    decide() {
        const t = nowMs();
        const q = this.partner;
        const g = this.ground;
        const away = this.awayMs();
        const d = q && q.ground && !q.hidden && !q.scripted ? q.x - this.x : 0;
        const level = d && q.ground.win === g.win;
        // Kaji likes to be near her
        if (!this.char.main && Math.abs(d) > 220 && away < SLEEPY_MS && Math.random() < 0.5) {
            if (q.ground.win && !level && Math.random() < 0.6 && this.act('window', true, q.ground.win)) return;
            if (level && this.act('run', true, q.x - Math.sign(d) * rnd(70, 130))) return;
        }
        if (world.onBat && this.battery > 0 && this.battery <= LOW_BATTERY && t - this.lastLow > LOW_EVERY_MS) {
            this.lastLow = t;
            this.say(_('Battery: %d%%!').format(this.battery), 4000);
            this.rest();
            return;
        }
        if (
            !world.onBat &&
            away < SLEEPY_MS &&
            t - (this.autoPower || 0) > AUTO_POWER_MS &&
            this.energy > 60 &&
            Math.random() < 0.06
        ) {
            this.autoPower = t;
            this.power(1 + Math.floor(Math.random() * this.sheet.forms.length), true);
            return;
        }
        if (this.players.size && Math.random() < 0.55) {
            this.act('dance');
            return;
        }
        const [px, py] = pointer();
        const mx = px - this.x;
        const my = Math.abs(py - this.y + 33);
        const mouse = Math.hypot(mx, my) < 240;
        const hour = new Date().getHours();
        const night = hour >= 23 || hour < 7;
        const list =
            away > SLEEPY_MS
                ? { loaf: 6, yawn: 2.5, wash: 2, ear: 1, look: 1 }
                : {
                      walk: 6,
                      hop: 5,
                      run: 1.5,
                      window: this.platforms().some(p => p.win !== g.win) ? 5 : 0,
                      sit: g.win ? 6 : 0,
                      down: g.win ? 3 : 0,
                      look: 1.5,
                      ears: 1.5,
                      alert: 1,
                      wash: 2,
                      ear: 1.2,
                      scratch: 1.5,
                      dig: 1,
                      work: 1.2,
                      loaf: 0.6,
                      stretch: 0.6,
                      twirl: 0.4,
                      yawn: night ? 2 : 0.3,
                      chat: 1.5,
                      you: mouse ? 2 : 0.6,
                      hi: mouse ? 4 : 0.6,
                      chase: my < 200 && Math.abs(mx) > 130 && Math.abs(mx) < 600 ? 2.5 : 0,
                      wave: level && Math.abs(d) < 280 && ['idle', 'walk'].includes(q.state) ? 2 : 0,
                      ...this.char.likes,
                  };
        if (list[this.did]) list[this.did] *= 0.25; // not the same thing twice in a row
        const what = (this.did = choose(list));
        if (what === 'chat') {
            this.rest();
            this.say(pick(this.char.idle));
        } else if (what === 'wave') {
            // waves, and the other one answers
            this.turn(Math.sign(d));
            this.act('wave');
            q.want(() => {
                q.turn(-Math.sign(d));
                q.act('wave');
            }, 2500);
        } else if (what === 'chase') {
            // chases the mouse
            if (this.act('run', true, px) && Math.random() < 0.4)
                this.say(pick([_("I'll get you!"), _('Wait for me!')]), 1300);
        } else if (!this.act(what)) this.act('hop');
    }

    leave(vx, vy) {
        this.ground = null;
        this.vx = vx;
        this.vy = vy;
        this.spin = 0;
        this.tumbled = false;
        this.hang(false);
        this.set('air');
    }
    landed(ms, hard = false) {
        this.hard = hard;
        this.skip = null;
        this.set('land', ms);
    }
    hang(v) {
        // hanging by the ears: rotates around them
        if (v === !!this.hung) return;
        this.hung = v;
        this.sprite.set_pivot_point(0.5, v ? 0.1 : 0.5);
        if (!v) this.tilt(0, 0);
    }

    // ---------- sleep: the system itself wakes it up, when you touch the computer again ----------
    fallAsleep() {
        this.set('sleep');
        this.auto = true;
        this.sleepy = false;
        if (this.idle && !this.wakeId)
            this.wakeId = this.idle.add_user_active_watch(() => {
                this.wakeId = 0;
                this.schedule(1);
            });
    }
    unwatchWake() {
        if (this.wakeId) {
            this.idle.remove_watch(this.wakeId);
            this.wakeId = 0;
        }
    }

    // ---------- mouse ----------
    onPress(ev) {
        if (this.scripted && this.duo) this.duo.stop();
        const b = ev.get_button();
        if (b === 3) {
            this.act('eat');
            return Clutter.EVENT_STOP;
        }
        if (b !== 1) return Clutter.EVENT_PROPAGATE;
        const [px, py] = pointer();
        this.press = { x: px, y: py, moved: false, trail: [[nowMs(), px, py]], from: this.state };
        this.jig = 0;
        this.spin = 0;
        this.tumbled = false;
        this.tilt(0, 0);
        this.tailOn(false);
        this.vx = this.vy = 0;
        this.set('held');
        return Clutter.EVENT_STOP;
    }

    tickHeld(t) {
        const [px, py, mods] = pointer();
        const p = this.press;
        if (Math.hypot(px - p.x, py - p.y) > 6) p.moved = true;
        p.trail.push([t, px, py]);
        while (p.trail.length > 2 && t - p.trail[0][0] > 110) p.trail.shift();
        if (p.moved) {
            // held by the ears: swings behind the movement and kicks its legs
            this.ground = null;
            this.hang(true);
            const [ot, ox] = p.trail[0];
            const v = (px - ox) / Math.max(0.03, (t - ot) / 1000);
            const a = clamp(-v * 0.045, -38, 38);
            this.tilt((this.rb || 0) + (a - (this.rb || 0)) * 0.3, 0);
            this.show(
                Math.abs(this.rb || 0) > 8
                    ? this.rb > 0
                        ? 'held1'
                        : 'held2'
                    : Math.floor(t / 260) % 2
                      ? 'held1'
                      : 'held2'
            );
            this.x = px;
            this.y = py + this.h - 12;
        }
        if (mods & Clutter.ModifierType.BUTTON1_MASK) return STEP;
        this.press = null;
        this.hang(false);
        if (!p.moved) {
            // leave 'held' first: act() refuses actions while the rabbit is being carried
            if (this.ground) {
                this.rest();
                this.act('pet');
            } else if (this.form) {
                this.set('fly');
                this.flyMode('hover', 1500);
                this.act('pet');
            } else this.set('air');
            return STEP;
        }
        const [t0, x0, y0] = p.trail[0];
        const dt = Math.max(0.03, (t - t0) / 1000);
        this.leave(clamp((px - x0) / dt, -THROW_MAX, THROW_MAX), clamp((py - y0) / dt, -THROW_MAX, THROW_MAX));
        if (Math.abs(this.vx) > 40) this.dir = this.vx > 0 ? 1 : -1;
        // thrown hard: goes tumbling
        if (!this.form && Math.hypot(this.vx, this.vy) > 620) {
            this.spin = clamp(this.vx * 0.9, -620, 620) || 300;
            this.tumbled = true;
        }
        if (this.form) {
            // transformed, it does not fall: it brakes in the air
            this.set('fly');
            this.flyMode('hover', 1200);
            this.pose = null;
            this.flyEnd = Math.max(this.flyEnd || 0, nowMs() + 8000);
        }
        return STEP;
    }

    // staggers, with little stars around the head
    dizzy() {
        this.set('dizzy', 1500);
        this.say(pick([_("I'm so dizzy..."), _('Again!'), _('Whoa whoa whoa...')]), 1500);
        for (let i = 0; i < 3; i++)
            this.fx.add({
                strip: this.fx.strip('star'),
                x: this.x,
                y: this.y - 56,
                loop: 132,
                ms: 1500,
                every: 66,
                f: (q, k, t) => {
                    const a = t / 170 + i * 2.1;
                    q.x = this.x + Math.cos(a) * 26;
                    q.y = this.y - 56 + Math.sin(a) * 8;
                },
            });
    }

    // ---------- physics ----------
    tickAir(t, dt) {
        const m = this.mon();
        const half = this.w / 3;
        const prev = this.y;
        this.vy = Math.min(this.vy + GRAVITY * dt, 1600);
        this.x += this.vx * dt;
        this.y += this.vy * dt;
        if (this.x < m.x + half || this.x > m.x + m.width - half) {
            // hits the wall
            this.x = clamp(this.x, m.x + half, m.x + m.width - half);
            this.vx = -this.vx * 0.5;
            this.dir = -this.dir;
            this.spin = -this.spin * 0.6;
        }
        // pushes off, goes up stretched, tucks its legs at the top, reaches for the floor; from very high, it flails
        const v = this.vy;
        if (this.spin) this.tilt((this.rb || 0) + this.spin * dt, 0);
        this.show(
            this.spin || v > 480
                ? Math.floor(t / 90) % 2
                    ? 'fall1'
                    : 'fall2'
                : v < -110
                  ? t - this.t0 < 40
                      ? 'hop2'
                      : 'hop3'
                  : v < 70
                    ? 'hop4'
                    : 'hop5'
        );
        if (this.vy <= 0) return STEP;
        let best = this.y >= this.floorY() ? { y: this.floorY(), win: null } : null;
        for (const p of this.platforms())
            if (
                p.win !== this.skip &&
                prev <= p.r.y + 1 &&
                this.y >= p.r.y &&
                this.holds(p, this.x) &&
                (!best || p.r.y < best.y)
            )
                best = { y: p.r.y, win: p.win, rx: p.x };
        if (!best) return STEP;
        const hard = this.vy > 900 || this.tumbled;
        this.ground = best;
        this.y = best.y;
        this.vx = this.vy = 0;
        this.spin = 0;
        this.tilt(0, 0);
        this.landed(hard ? 300 : this.hops > 0 ? (this.gait === DASH ? 33 : 66) : 140, hard);
        if (!this.form) this.dust(hard ? 3 : 1);
        if (this.greet) {
            this.greet = false;
            this.say(this.char.hello, 3200);
            this.want(() => this.act('hi', true));
        }
        return STEP;
    }

    // returns false if there is no floor left
    followGround() {
        const g = this.ground;
        if (!g.win) {
            this.y = this.floorY();
            return true;
        }
        const p = (this.plat = this.platforms().find(q => q.win === g.win));
        if (p) {
            this.x += p.x - g.rx;
            g.rx = p.x;
            this.y = g.y = p.r.y;
            const m = this.mon();
            if (this.holds(p, this.x) && this.x > m.x && this.x < m.x + m.width) return true;
        }
        // someone closed its window
        if (!p && !windows().includes(g.win) && this.floorY() - this.y > 150) this.say(_('Heeey!'), 1200);
        this.x = clamp(this.x, this.mon().x + this.w / 3, this.mon().x + this.mon().width - this.w / 3);
        this.leave(0, 0);
        return false;
    }

    // ---------- one step ----------
    tick(t) {
        const dt = clamp((t - this.last) / 1000, 0, 0.08);
        const rev = this.rev;
        this.last = t;
        if (this.hidden) return Infinity;
        this.tickEnergy(t);
        let n = STEP; // ms until the next change
        if (this.state === 'held') n = this.tickHeld(t);
        else if (this.state === 'duo') n = this.tickDuo(t);
        else if (this.state === 'fly') n = this.tickFly(t, dt);
        else if (this.state === 'charge') {
            if (!this.ground || this.followGround()) n = this.tickCharge(t);
        } else if (this.state === 'pose' && !this.ground) {
            this.show('stand');
            if (t >= this.until) this.takeoff();
        } else if (!this.ground) n = this.tickAir(t, dt);
        else if (this.followGround()) n = this.tickGround(t, dt);
        if (this.rev !== rev) n = STEP; // changed state along the way
        if (this.tail && this.state !== 'fly' && !(this.mv && this.mv.trail)) this.tailOn(false);
        if (this.state !== 'charge' && this.state !== 'calm' && !this.gone) {
            if (this.look !== this.form) {
                this.look = this.form;
                this.jig = 0;
                if (!this.form) this.auraOn(false);
            }
            if (this.form) {
                this.drawAura(this.form, t, 215);
                n = Math.min(n, until(t, AURA_MS));
                if (this.sheet.forms[this.form - 1].sparks && t > (this.sparkAt || 0)) {
                    this.sparkAt = t + rnd(400, 1500);
                    this.spark();
                }
            }
        }
        if (this.bubble.visible) {
            if (t >= this.bubbleUntil) this.hush();
            else n = Math.min(n, this.bubbleUntil - t);
        }
        if (this.barOn) n = Math.min(n, 500);
        if (this.ground && this.ground.win) n = Math.min(n, 1000); // safety net: is the window still there?
        this.place(n > 2 * STEP);
        return n;
    }

    // on the floor or on top of a window
    tickGround(t, dt) {
        if (this.wish && ['idle', 'sleep', 'type', 'dance', 'walk', 'run', 'gesture'].includes(this.state)) {
            const w = this.wish;
            this.wish = null;
            if (t < w.exp) {
                this.auto = false;
                this.unwatchWake();
                this.rest();
                w.fn();
                return STEP;
            }
        }
        this.maybeDodge(t);
        const left = this.until - t;
        const done = left <= 0;
        if (t < this.turning) {
            this.show('front');
            return this.turning - t;
        }
        switch (this.state) {
            case 'idle': {
                this.watchPanel();
                if (this.form) {
                    this.calm();
                    return STEP;
                }
                if (this.awayMs() > SLEEP_AFTER_MS) {
                    // yawns and falls asleep
                    if (this.sleepy) this.fallAsleep();
                    else {
                        this.sleepy = true;
                        this.act('yawn');
                    }
                    return STEP;
                }
                this.sleepy = false;
                if (t < this.tiredUntil) {
                    this.show(Math.floor(t / 600) % 2 ? 'sad2' : 'sad1');
                    return until(t, 600);
                }
                if (done) {
                    this.decide();
                    return STEP;
                }
                const b = (t + this.blinkOff) % BLINK_MS;
                const still = world.onBat;
                const low = !still && Math.floor(t / BREATH_MS) % 2; // on battery it does not breathe, only blinks
                this.show(b < 165 ? (low ? 'breathe2' : 'blink') : low ? 'breathe' : 'stand');
                return Math.min(left, b < 165 ? 165 - b : BLINK_MS - b, still ? Infinity : until(t, BREATH_MS));
            }
            case 'gesture': {
                const { G, f } = this.gest;
                const i = Math.max(0, Math.floor((t - this.t0) / G.ms));
                if (i >= f.length) {
                    const rev = this.rev;
                    if (G.end) G.end(this);
                    if (this.rev === rev) this.rest();
                    return STEP;
                }
                if (i !== this.gest.i) {
                    this.gest.i = i;
                    if (G.each) G.each(this, i);
                }
                this.show(f[i]);
                return this.t0 + (i + 1) * G.ms - t;
            }
            case 'walk': {
                if (done) {
                    this.rest();
                    return STEP;
                }
                const m = this.mon();
                const g = this.ground;
                const ahead = d => {
                    const x = this.x + d * 24;
                    return x > m.x && x < m.x + m.width && (!g.win || this.holds(this.plat, x));
                };
                if (!ahead(this.dir)) {
                    // at the edge: on a window, sits there or jumps down; otherwise, turns around
                    const r = g.win ? Math.random() : 1;
                    if (r < 0.75 && this.act(r < 0.45 ? 'sit' : 'down')) return STEP;
                    if (ahead(-this.dir)) this.turn(-this.dir);
                    else this.rest();
                    return STEP;
                }
                const k = Math.floor(t / WALK_MS);
                if (k !== this.pace) {
                    this.pace = k;
                    this.x += this.dir * WALK_STEP;
                    this.show(WALK[k % 4]);
                }
                return until(t, WALK_MS);
            }
            case 'run': {
                const to = this.goal - this.x;
                const v = RUN_V * dt;
                if (Math.abs(to) <= v || done || (this.ground.win && !this.holds(this.plat, this.x + this.dir * 24))) {
                    // brakes
                    this.landed(190);
                    this.dust(2);
                    return STEP;
                }
                this.x += Math.sign(to) * v;
                this.show(RUN[Math.floor((t - this.t0) / RUN_MS) % 4]);
                return STEP;
            }
            case 'calm':
                return this.tickCalm(t);
            case 'crouch':
                this.show('hop1');
                if (this.jump && !this.form) this.jig = Math.floor(t / 66) % 2 ? 3 : 0; // wiggles before a big jump
                if (!done) return this.jump ? Math.min(left, 66) : left;
                this.jig = 0;
                if (this.jump) {
                    const up = Math.max(0, this.y - this.jump.y) + JUMP_CLEAR;
                    const drop = Math.max(0, this.jump.y - (this.y - up));
                    const T = Math.sqrt((2 * up) / GRAVITY) + Math.sqrt((2 * drop) / GRAVITY);
                    this.leave((this.jump.x - this.x) / T, -Math.sqrt(2 * GRAVITY * up));
                    this.jump = null;
                } else {
                    this.hops--;
                    const k = 1 + 0.1 * this.form;
                    const G = this.gait;
                    this.leave(this.dir * G.vx * k * k, -G.vy * k);
                }
                return STEP;
            case 'land': {
                // squashes and stretches back; from very high, it gets dizzy
                const flat = this.hard ? 220 : 70;
                this.show(t - this.t0 < flat ? 'hop6' : 'hop7');
                if (!done) return t - this.t0 < flat ? Math.min(left, flat - (t - this.t0)) : left;
                if (this.hops > 0) this.set('crouch', this.gait === DASH ? 33 : 60);
                else if (this.tumbled) {
                    this.tumbled = false;
                    this.dizzy();
                } else if (this.hard && !this.form) this.act('shake', true);
                else this.rest();
                return STEP;
            }
            case 'pet':
                this.show(Math.floor(t / 132) % 2 ? 'happy2' : 'happy');
                if (done) this.rest();
                return until(t, 132);
            case 'dizzy':
                this.show(Math.floor(t / 220) % 2 ? 'dizzy' : 'hurt');
                if (done) this.act('shake', true);
                return until(t, 220);
            case 'eat': {
                // chewing
                const k = 1 - left / (this.until - this.t0);
                const i = k < 0.33 ? 1 : k < 0.66 ? 2 : 3;
                this.show(k > 0.92 ? 'happy' : (Math.floor(t / 165) % 2 ? 'chew' : 'eat') + i);
                if (done) {
                    this.act('pet', true);
                    this.say(_('Yum!'), 1400);
                }
                return until(t, 165);
            }
            case 'type':
                this.show(this.nkeys % 2 ? 'type1' : 'type2');
                if (t - this.lastKey > TYPE_STOP_MS) this.rest();
                return 500;
            case 'pose':
                this.show('stand');
                if (done) this.takeoff();
                return left;
            case 'dance': {
                const half = Math.floor((t * 2) / BEAT_MS);
                this.dir = Math.floor(half / 8) % 2 ? -1 : 1;
                this.show(DANCE[half % DANCE.length]);
                this.sing(t);
                if (done) this.rest();
                return until(t, BEAT_MS / 2);
            }
            case 'sad':
                this.show(Math.floor(t / 450) % 2 ? 'sad2' : 'sad1');
                if (done) this.rest();
                return until(t, 450);
            case 'sleep': {
                if (this.form) this.setForm(0);
                const nap = t - this.t0;
                const deep = this.auto && nap > DEEP_MS;
                if (this.auto ? this.awayMs() < 5000 : nap > 15000) {
                    this.auto = false;
                    this.unwatchWake();
                    this.act('stretch');
                    this.say(_('Good to see you!'), 2600);
                    return STEP;
                }
                if (deep) {
                    this.show('sleep1');
                    return 60000;
                }
                this.show(Math.floor(t / 960) % 2 ? 'sleep2' : 'sleep1');
                if (t > this.zAt) {
                    this.zAt = t + 3600;
                    const z = this.fx.strip('zed');
                    this.floatUp(z.at(0), 15, 15, 14 * this.dir, 1700, 240);
                }
                return until(t, 960);
            }
            case 'charge':
            case 'fly':
                return STEP; // just changed: handled in the next step
            default:
                this.rest();
                return STEP;
        }
    }

    toggle() {
        if (this.scripted && this.duo) this.duo.stop();
        this.wanted = !this.wanted;
        if (this.wanted) {
            this.leave(0, 0);
            this.y = this.mon().y - 10;
            this.greet = true;
        }
        this.refreshHidden();
    }

    destroy() {
        this.kit.clock.remove(this.job);
        this.ground = null;
        this.unwatchWake();
        this.unwatchTyping();
        this.unwatchPanel();
        this.sigs.forEach(([o, id]) => o.disconnect(id));
        this.subs.forEach(id => Gio.DBus.session.signal_unsubscribe(id));
        this.subs = null;
        this.timeouts.forEach(id => GLib.source_remove(id));
        this.timeouts.clear();
        Main.layoutManager.removeChrome(this.hit);
        this.hit.destroy();
        this.layer.destroy();
    }
}

var api = { Pet, BALL, AIR, WALK, RUN, DANCE, YAWN, BEAT_MS, CARROT_ENERGY, CHARGE_MS, world };
