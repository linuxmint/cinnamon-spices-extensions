/* file-log.js */
// PERSISTENT ENGINE LOG. The journal (global.log) is only as good as the
// session that printed it — the user needs a durable trail that survives
// cinnamon --replace and reads back AFTER a weird moment was seen on screen
// (observed pain: "youtube stayed at 50%" diagnosed hours later from a
// stdout capture that happened to exist). One always-on file next to the
// state: ~/.config/<uuid>/engine.log, size-capped and rotated on open,
// never throws, never blocks the retile path.

const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;

const MAX_BYTES = 512 * 1024;

function _stamp() {
    const us = GLib.get_real_time();
    const sec = Math.floor(us / 1000000);
    const ms = Math.floor((us % 1000000) / 1000);
    const dt = GLib.DateTime.new_from_unix_local(sec);
    return `${dt.format('%m-%d %H:%M:%S')}.${String(ms).padStart(3, '0')}`;
}

class EngineLog {
    #path;
    #file;
    #stream = null;
    #bytes = 0;

    constructor(path) {
        this.#path = path;
        this.#open();
    }

    #header(why) {
        return `# omarchy-scrolling-tile engine log — opened ${GLib.DateTime.new_now_local().format('%Y-%m-%d %H:%M:%S')}${why ? ` (${why})` : ''}\n`;
    }

    #open() {
        try {
            this.#file = Gio.File.new_for_path(this.#path);
            const parent = this.#file.get_parent();
            if (parent && !parent.query_exists(null)) parent.make_directory_with_parents(null);
            let why = null;
            if (this.#file.query_exists(null)) {
                const info = this.#file.query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null);
                if (info && info.get_size() > MAX_BYTES) {
                    why = 'rotated: size cap';
                } else if (info) {
                    this.#bytes = info.get_size();
                }
            } else {
                why = 'fresh';
            }
            if (why) {
                const [ok] = this.#file.replace_contents(this.#header(why), null, false,
                    Gio.FileCreateFlags.REPLACE_DESTINATION, null);
                if (!ok) throw new Error('engine-log: header write failed');
                this.#bytes = 0;
            }
            this.#stream = this.#file.append_to(Gio.FileCreateFlags.NONE, null);
        } catch (e) {
            this.#stream = null;
            try { global.log(`omarchy-scrolling-tile: engine-log unavailable: ${e}`); } catch (e2) {}
        }
    }

    line(msg) {
        if (!this.#stream) return;
        const text = `${_stamp()} ${msg}\n`;
        try {
            this.#stream.write_all(new TextEncoder().encode(text), null);
            this.#bytes += text.length;
            if (this.#bytes > MAX_BYTES) {
                try { this.#stream.close(null); } catch (e) {}
                this.#stream = null;
                this.#open(); // header sees size > cap → rotates
                this.line('(log rotated)');
            }
        } catch (e) {
            try { this.#stream.close(null); } catch (e2) {}
            this.#stream = null;
            this.#open(); // one reopen attempt on write failure
        }
    }

    close() {
        if (!this.#stream) return;
        try { this.#stream.close(null); } catch (e) {}
        this.#stream = null;
    }
}

module.exports = { EngineLog };
/* file-log.js END */
