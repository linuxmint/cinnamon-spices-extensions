// Yubi & Kaji: two pixel-art rabbits that live on your desktop.
// Copyright (C) 2026 yberudev
// License: GPL-3.0-or-later (see LICENSE)
//
//   engine.js   one clock, recycled effects, drawings and scripts
//   letters.js  their handwriting: a small pixel font, for bubbles and signs
//   rabbit.js   one rabbit: physics, a will of its own, powers, flight and reactions
//   scenes.js   what they do together: kiss, hug, nap, carrot, dance and tag
//   fight.js    the fight: a deck of moves, energy bars, anime banners and a finishing move
//   sound.js    their sounds, which make_sounds.py synthesizes the first time and mixer.py plays during the fights
//   *.json      the drawings, as text: one letter per pixel, colored with the palette of each form
//   terminal.bash   optional: the `yubi` and `kaji` commands, and how your own commands went
//
// Physics: the floor is the top of the bottom panel when it is showing, or the bottom of the screen when it is hidden;
// the top of every window is a platform. The terminal is the favorite perch: Yubi flies there when you open one, and
// flights end on it. If it touches the top of the screen, they stand on its title bar.
// With you: click = pet; drag = pick up (it swings) and throw; right click = carrot; wheel = go up or down a form;
// Super+Y = hide or call both. They vanish while a window is full screen.
// Energy (0-100): transforming, flying and attacking use it up; at zero, the transformation ends. Landing ends it too:
// on the floor and on windows they are always in their normal form.
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Meta = imports.gi.Meta;
const St = imports.gi.St;
const Main = imports.ui.main;
const Settings = imports.ui.settings;
const Extension = imports.ui.extension;
// `use` loads another file and gives what it shares in its `api`: with the new importer of Cinnamon 6.8, or with the
// old one in the versions before it
const use = f => (Extension.getCurrentExtension ? Extension.getCurrentExtension().imports[f] : require(`./${f}`)).api;
const { _, SCALE, oops, Clock, Fx } = use('engine');
const { Pet, world } = use('rabbit');
const { Duo } = use('scenes');
const { Sounds } = use('sound');

const DRAWINGS = ['yubi', 'kaji', 'fx'];
const ROOM = { width: 1000, height: 560 }; // a fight needs this much room: on a small screen, they do not outgrow it

class Home {
    constructor({ uuid, path }) {
        this.path = path;
        this.drawings = {};
        this.keys = [];
        this.stopped = new Gio.Cancellable();
        const s = (this.settings = {});
        this.store = new Settings.ExtensionSettings(s, uuid);
        this.store.bind('yubi', 'yubi', () => this.summon(this.yubi, s.yubi));
        this.store.bind('kaji', 'kaji', () => this.summon(this.kaji, s.kaji));
        this.store.bind('size', 'size', () => this.resize());
        this.store.bind('power-sound', 'powerSound');
        this.store.bind('fight-sound', 'fightSound');
        this.store.bind('hotkey', 'hotkey', () => this.grabKeys());
        this.sounds = new Sounds(path, s);
        this.signals = [
            [global, global.connect('scale-changed', () => this.resize())],
            [Main.layoutManager, Main.layoutManager.connect('monitors-changed', () => this.resize())],
            [
                global.display,
                global.display.connect('accelerator-activated', (d, key) => {
                    if (this.keys.includes(key)) this.toggle();
                }),
            ],
        ];
        this.grabKeys();
        DRAWINGS.forEach(name =>
            Gio.File.new_for_path(`${path}/${name}.json`).load_contents_async(this.stopped, (file, res) => {
                if (this.stopped.is_cancelled()) return;
                try {
                    this.drawings[name] = JSON.parse(new TextDecoder().decode(file.load_contents_finish(res)[1]));
                    if (DRAWINGS.every(n => this.drawings[n])) this.moveIn();
                } catch (e) {
                    oops(e);
                }
            })
        );
    }

    // ---------- the rabbits ----------
    moveIn() {
        const clock = new Clock();
        const scale = this.scale();
        const fx = new Fx(clock, this.drawings.fx, scale);
        world.scale = scale;
        world.list = null;
        this.kit = { clock, fx, scale, sheets: this.drawings, sounds: this.sounds, settings: this.settings };
        Main.uiGroup.insert_child_above(fx.world, global.window_group);
        this.yubi = new Pet('yubi', this.kit);
        this.kaji = new Pet('kaji', this.kit);
        this.duo = new Duo(this.yubi, this.kaji, this.kit);
    }

    moveOut() {
        if (!this.kit) return;
        this.duo.destroy();
        this.yubi.destroy();
        this.kaji.destroy();
        this.kit.fx.destroy();
        this.kit.clock.destroy();
        this.kit = this.yubi = this.kaji = this.duo = null;
    }

    // how many times bigger than the usual 3 px per pixel of the drawings
    scale() {
        const m = Main.layoutManager.primaryMonitor;
        const wanted = this.settings.size * global.ui_scale;
        const most = Math.floor(SCALE * Math.min(m.width / ROOM.width, m.height / ROOM.height));
        return Math.min(wanted, Math.max(SCALE, most)) / SCALE;
    }

    resize() {
        if (!this.kit || this.scale() === this.kit.scale) return;
        this.moveOut();
        this.moveIn();
    }

    summon(pet, yes) {
        if (pet && pet.wanted !== yes) pet.toggle();
    }

    // both go away, or the ones that live here come back
    gather(yes) {
        [this.yubi, this.kaji].forEach(p => this.summon(p, yes && this.settings[p.id]));
    }
    toggle() {
        if (this.kit) this.gather(!this.yubi.wanted && !this.kaji.wanted);
    }

    // Main.keybindingManager makes muffin rebuild every shortcut, and the screen freezes for a while (0.7 s on a small
    // laptop); this only asks for one key
    grabKeys() {
        this.keys.forEach(key => global.display.ungrab_accelerator(key));
        this.keys = this.settings.hotkey
            .split('::')
            .filter(name => name)
            .map(name => global.display.grab_accelerator(name, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT))
            .filter(key => key !== Meta.KeyBindingAction.NONE);
    }

    destroy() {
        this.stopped.cancel();
        this.sounds.destroy();
        this.moveOut();
        this.signals.forEach(([object, id]) => object.disconnect(id));
        this.keys.forEach(key => global.display.ungrab_accelerator(key));
        this.store.finalize();
    }

    // ---------- buttons of the settings ----------
    ask(scene) {
        if (this.kit) {
            this.gather(true);
            this.duo.play(scene, true);
        }
    }
    powerUp(pet) {
        if (this.kit) {
            this.gather(true);
            pet.want(() => pet.power(pet.form + 1));
        }
    }
    onFight() {
        this.ask('fight');
    }
    onKiss() {
        this.ask('kiss');
    }
    onHug() {
        this.ask('hug');
    }
    onCarrot() {
        this.ask('carrot');
    }
    onDance() {
        this.ask('dance');
    }
    onTag() {
        this.ask('tag');
    }
    onNap() {
        this.ask('nap');
    }
    onYubiPower() {
        this.powerUp(this.yubi);
    }
    onKajiPower() {
        this.powerUp(this.kaji);
    }

    onCopyLine() {
        const file = GLib.shell_quote(`${this.path}/terminal.bash`);
        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, `if [ -f ${file} ]; then . ${file}; fi`);
        [this.yubi, this.kaji]
            .filter(p => p && p.wanted)
            .slice(0, 1)
            .forEach(p => p.say(_('Copied!')));
    }
}

let metadata = null;
let home = null;

function init(meta) {
    metadata = meta;
}

function enable() {
    disable(); // Cinnamon may enable it twice, if the list of extensions changes while it is starting
    home = new Home(metadata);
    return home;
}

function disable() {
    if (home) home.destroy();
    home = null;
}
