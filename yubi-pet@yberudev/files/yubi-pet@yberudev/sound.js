// The sounds of the rabbits. None comes with the extension: make_sounds.py synthesizes them the first time, at low
// priority, into the user's cache. Cinnamon plays the transformation; the fights are mixed by mixer.py, which only
// receives names of sounds and lives as long as the fight. Without Python or a sound server, everything is silent.
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Extension = imports.ui.extension;
const use = f => (Extension.getCurrentExtension ? Extension.getCurrentExtension().imports[f] : require(`./${f}`)).api;
const { UUID, clamp, rnd, nowMs, oops } = use('engine');

const VERSION = 1; // goes up when make_sounds.py changes: the sounds are made again
const SAME_MS = 45; // the same sound twice in a row counts as one
const PYTHON = ['python3', '-I', '-S'];

class Sounds {
    // path: the folder of the extension. settings: fightSound says whether the fights are heard
    constructor(path, settings) {
        this.path = path;
        this.settings = settings;
        this.ready = false;
        this.stopped = new Gio.Cancellable();
        this.folder = GLib.build_filenamev([GLib.get_user_cache_dir(), UUID, `sounds-${VERSION}`]);
        Gio.File.new_for_path(this.folder).query_info_async(
            'standard::type',
            Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_LOW,
            this.stopped,
            (file, res) => {
                try {
                    file.query_info_finish(res);
                    this.ready = true;
                } catch (e) {
                    if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) this.make();
                }
            }
        );
    }

    make() {
        try {
            const maker = Gio.Subprocess.new(
                [...PYTHON, `${this.path}/make_sounds.py`, this.folder],
                Gio.SubprocessFlags.NONE
            );
            maker.wait_check_async(this.stopped, (process, res) => {
                try {
                    this.ready = process.wait_check_finish(res);
                } catch (e) {
                    if (!this.stopped.is_cancelled()) oops(e);
                }
            });
        } catch (e) {
            oops(e);
        }
    }

    // the transformation
    powerUp() {
        if (this.ready)
            global.display
                .get_sound_player()
                .play_from_file(Gio.File.new_for_path(`${this.folder}/power.wav`), 'Yubi & Kaji', null);
    }

    // The sounds of a fight. Only the ones you ask for are heard. m: the monitor, to know which side they come from
    fight(m, asked) {
        return new FightSounds(
            this.ready && asked && this.settings.fightSound ? [...PYTHON, `${this.path}/mixer.py`, this.folder] : null,
            m
        );
    }

    destroy() {
        this.stopped.cancel();
    }
}

class FightSounds {
    constructor(command, m) {
        this.m = m;
        this.pipe = null;
        this.last = {};
        if (!command) return;
        try {
            const mixer = Gio.Subprocess.new(command, Gio.SubprocessFlags.STDIN_PIPE);
            this.pipe = mixer.get_stdin_pipe();
            mixer.wait_async(null, (process, res) => {
                this.pipe = null;
                try {
                    process.wait_finish(res);
                } catch (e) {
                    oops(e);
                }
            });
        } catch (e) {
            oops(e);
        }
    }

    send(line) {
        // never waits: if the mixer cannot keep up, sounds are lost and the fight goes on
        if (this.pipe)
            try {
                this.pipe.write_nonblocking(new TextEncoder().encode(line + '\n'), null);
            } catch {
                this.pipe = null;
            }
    }

    // x: where on the screen it happens. tone: 1 = as it was made, 2 = an octave up and half as long; [a, b] = random
    play(name, x, vol = 1, tone = 1, delay = 0) {
        const t = nowMs();
        const key = name.replace('+', '');
        if (!this.pipe || t - (this.last[key] || 0) < SAME_MS) return false;
        this.last[key] = t;
        const side = clamp((((x - this.m.x) / this.m.width) * 2 - 1) * 0.6, -0.6, 0.6);
        const f = Array.isArray(tone) ? rnd(...tone) : tone;
        this.send([name, side.toFixed(2), vol.toFixed(2), clamp(f, 0.4, 2.5).toFixed(2), Math.round(delay)].join(' '));
        return true;
    }

    loop(name, x, vol, tone) {
        this.play('+' + name, x, vol, tone);
    }
    unloop(name) {
        this.send('-' + name);
    }

    end() {
        // lets whatever is playing finish
        const p = this.pipe;
        this.pipe = null;
        if (p)
            try {
                p.close(null);
            } catch (e) {
                oops(e);
            }
    }

    // silence, right now
    kill() {
        this.send('!');
        this.end();
    }
}

var api = { Sounds };
