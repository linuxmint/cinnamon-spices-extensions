// Pill: a small status pill at the top of the screen for Cinnamon.
const { Cinnamon, CinnamonDesktop, Clutter, Gio, GLib, Pango, Soup, St } = imports.gi;
const FileUtils = imports.misc.fileUtils;
const Main = imports.ui.main;
const MessageTray = imports.ui.messageTray;
const Settings = imports.ui.settings;
const Gettext = imports.gettext;

const UUID = 'pill@acrascov-svg';
const STATE_DIR = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'pill']);
const TIMER_FILE = `${STATE_DIR}/timer`;
const MAX_ART = 5000000;
const STALE_SECONDS = 2 * 3600;
const DONE_SECONDS = 600;

Gettext.bindtextdomain(UUID, GLib.get_home_dir() + '/.local/share/locale');
function _(text) {
    return Gettext.dgettext(UUID, text);
}

function now() {
    return Math.floor(Date.now() / 1000);
}

function label(text, style = '') {
    const l = new St.Label({ text: String(text), style_class: style, y_align: Clutter.ActorAlign.CENTER });
    l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return l;
}

function icon(name, size = 16) {
    return new St.Icon({ icon_name: name, icon_type: St.IconType.SYMBOLIC, icon_size: size, y_align: Clutter.ActorAlign.CENTER });
}

function box(style, children = [], vertical = false) {
    const b = new St.BoxLayout({ style_class: style, vertical });
    children.forEach(c => c && (vertical ? b.add_child(c) : b.add(c, { y_fill: false, y_align: St.Align.MIDDLE })));
    return b;
}

function button(child, onClick, style = 'pill-button') {
    const b = new St.Button({ style_class: style, can_focus: true, y_align: Clutter.ActorAlign.CENTER });
    b.set_child(typeof child === 'string' ? label(child) : child);
    b.connect('clicked', onClick);
    return b;
}

function mmss(seconds) {
    const s = Math.max(0, seconds);
    const h = Math.floor(s / 3600);
    const m = Math.floor(s / 60) % 60;
    const tail = `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    return h ? `${h}:${tail}` : tail;
}

// ---------------------------------------------------------------- weather

function weatherLook(code, day = true) {
    if (code === 0) return [day ? 'weather-clear' : 'weather-clear-night', _('Clear')];
    if (code <= 2) return [day ? 'weather-few-clouds' : 'weather-few-clouds-night', _('Partly cloudy')];
    if (code === 3) return ['weather-overcast', _('Overcast')];
    if (code <= 48) return ['weather-fog', _('Fog')];
    if (code <= 57) return ['weather-showers-scattered', _('Drizzle')];
    if (code <= 67) return ['weather-showers', _('Rain')];
    if (code <= 77) return ['weather-snow', _('Snow')];
    if (code <= 82) return ['weather-showers', _('Showers')];
    if (code <= 86) return ['weather-snow', _('Snow showers')];
    return ['weather-storm', _('Thunderstorm')];
}

class Weather {
    constructor(onChange, onRain) {
        this._onChange = onChange;
        this._onRain = onRain;
        this._session = new Soup.Session({ timeout: 20 });
        this._cancel = new Gio.Cancellable();
        this._generation = 0;
        this.places = [];
        this.index = 0;
        this.data = null;
        this._lastRain = 0;
    }

    setPlaces(texts) {
        this.places = texts.map(t => t.trim()).filter(t => t);
        this.index = 0;
        this.data = null;
        this.refresh();
    }

    next() {
        this.index = (this.index + 1) % Math.max(1, this.places.length);
        this.refresh();
    }

    _get(url, done) {
        const message = Soup.Message.new('GET', url);
        this._session.send_and_read_async(message, GLib.PRIORITY_LOW, this._cancel, (session, result) => {
            try {
                const bytes = session.send_and_read_finish(result);
                if (message.get_status() !== Soup.Status.OK) return;
                done(JSON.parse(new TextDecoder().decode(bytes.get_data())));
            } catch (e) {
                if (!this._cancel.is_cancelled()) global.log(`${UUID}: weather: ${e.message}`);
            }
        });
    }

    refresh() {
        const generation = ++this._generation;
        const text = this.places[this.index];
        if (!text) {
            this.data = null;
            this._onChange();
            return;
        }
        const m = text.match(/^(?:(.*?)=)?\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
        if (m) {
            this._forecast(generation, (m[1] || text).trim(), Number(m[2]), Number(m[3]));
            return;
        }
        this._get(`https://geocoding-api.open-meteo.com/v1/search?count=10&name=${encodeURIComponent(text)}`, r => {
            // The service lists bigger places first, so prefer the exact name.
            const found = r.results || [];
            const p = found.find(x => x.name.toLowerCase() === text.toLowerCase()) || found[0];
            if (p && generation === this._generation) this._forecast(generation, p.name, p.latitude, p.longitude);
        });
    }

    _forecast(generation, name, lat, lon) {
        const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
            '&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m,precipitation,is_day' +
            '&hourly=temperature_2m,precipitation_probability,weather_code,is_day&minutely_15=precipitation&forecast_minutely_15=12' +
            '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,' +
            'wind_speed_10m_max,wind_gusts_10m_max,sunrise,sunset' +
            '&forecast_days=7&timezone=auto&timeformat=unixtime&wind_speed_unit=ms';
        this._get(url, r => {
            if (generation !== this._generation) return;
            const t = now();
            const hours = [];
            r.hourly.time.forEach((time, i) => {
                if (time > t && hours.length < 6) {
                    hours.push({ time, temp: r.hourly.temperature_2m[i], rain: r.hourly.precipitation_probability[i],
                                 code: r.hourly.weather_code[i], day: !!r.hourly.is_day[i] });
                }
            });
            // Days and their hours are shown in the time of the place itself.
            const d = r.daily;
            const days = d.time.map((start, i) => {
                const end = i + 1 < d.time.length ? d.time[i + 1] : start + 86400;
                const blocks = [];
                r.hourly.time.forEach((time, n) => {
                    if (time < start || time >= end || (time - start) % 10800) return;
                    const rain = r.hourly.precipitation_probability.slice(n, n + 3).filter(x => x !== null);
                    blocks.push({ time, temp: r.hourly.temperature_2m[n], rain: rain.length ? Math.max(...rain) : null,
                                  code: r.hourly.weather_code[n], day: !!r.hourly.is_day[n] });
                });
                return { time: start, code: d.weather_code[i], max: d.temperature_2m_max[i], min: d.temperature_2m_min[i],
                         mm: d.precipitation_sum[i], rain: d.precipitation_probability_max[i], wind: d.wind_speed_10m_max[i],
                         gusts: d.wind_gusts_10m_max[i], sunrise: d.sunrise[i], sunset: d.sunset[i], blocks };
            });
            const c = r.current;
            this.data = { name, temp: c.temperature_2m, humidity: c.relative_humidity_2m, wind: c.wind_speed_10m,
                          code: c.weather_code, day: !!c.is_day, hours, days, offset: r.utc_offset_seconds };
            this._onChange();
            // Values are sums over the 15 minutes before each time.
            const steps = r.minutely_15.time.map((time, i) => [time, r.minutely_15.precipitation[i]]);
            const wet = steps.find(([time, mm]) => time > t && time <= t + 4500 && mm >= 0.1);
            if (wet && c.precipitation === 0 && t - this._lastRain > 3 * 3600) {
                this._lastRain = t;
                this._onRain(name, Math.max(5, Math.round((wet[0] - 900 - t) / 300) * 5));
            }
        });
    }

    destroy() {
        this._generation++;
        this._cancel.cancel();
        this._session.abort();
    }
}

// ------------------------------------------------------------------ music

const PlayerProxy = Gio.DBusProxy.makeProxyWrapper(`<node><interface name="org.mpris.MediaPlayer2.Player">
<method name="PlayPause"/><method name="Next"/><method name="Previous"/>
<property name="PlaybackStatus" type="s" access="read"/><property name="Metadata" type="a{sv}" access="read"/>
</interface></node>`);
const MPRIS = 'org.mpris.MediaPlayer2.';

class Music {
    constructor(onChange) {
        this._onChange = onChange;
        this._players = new Map();
        this._session = new Soup.Session({ timeout: 15 });
        this._cancel = new Gio.Cancellable();
        this._art = { url: null, gicon: null };
        this._bus = Gio.DBus.session;
        this._watch = this._bus.signal_subscribe('org.freedesktop.DBus', 'org.freedesktop.DBus', 'NameOwnerChanged',
            '/org/freedesktop/DBus', MPRIS.slice(0, -1), Gio.DBusSignalFlags.MATCH_ARG0_NAMESPACE, (_c, _s, _p, _i, _n, args) => {
                const [name, , owner] = args.deep_unpack();
                this._drop(name);
                if (owner) this._add(name);
                this._onChange();
            });
        this._bus.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'ListNames', null, null,
            Gio.DBusCallFlags.NONE, -1, this._cancel, (bus, result) => {
                try {
                    bus.call_finish(result).deep_unpack()[0].filter(n => n.startsWith(MPRIS)).forEach(n => this._add(n));
                } catch (e) {
                    if (!this._cancel.is_cancelled()) global.logError(e);
                }
            });
    }

    _add(name) {
        if (this._players.has(name)) return;
        const entry = { proxy: null, signal: 0 };
        this._players.set(name, entry);
        new PlayerProxy(this._bus, name, '/org/mpris/MediaPlayer2', (proxy, error) => {
            if (error || this._players.get(name) !== entry) return;
            entry.proxy = proxy;
            entry.signal = proxy.connect('g-properties-changed', () => this._onChange());
            this._onChange();
        }, this._cancel);
    }

    _drop(name) {
        const entry = this._players.get(name);
        if (entry && entry.proxy) entry.proxy.disconnect(entry.signal);
        this._players.delete(name);
    }

    // The player that is playing now, else a paused one, else null.
    current() {
        let best = null;
        for (const { proxy } of this._players.values()) {
            if (!proxy || !['Playing', 'Paused'].includes(proxy.PlaybackStatus)) continue;
            if (!best || (proxy.PlaybackStatus === 'Playing' && best.PlaybackStatus !== 'Playing')) best = proxy;
        }
        if (!best) return null;
        const meta = {};
        for (const [k, v] of Object.entries(best.Metadata || {})) meta[k] = v.deep_unpack();
        if (!meta['xesam:title']) return null;
        const artist = meta['xesam:artist'];
        const art = String(meta['mpris:artUrl'] || '');
        this._loadArt(art);
        return { title: String(meta['xesam:title']), artist: Array.isArray(artist) ? artist.join(', ') : String(artist || ''),
                 playing: best.PlaybackStatus === 'Playing', art: this._art.gicon, proxy: best };
    }

    _loadArt(url) {
        if (url === this._art.url) return;
        const art = this._art = { url, gicon: null };
        if (url.startsWith('file://')) {
            const file = Gio.File.new_for_uri(url);
            file.query_info_async('standard::type', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_LOW, this._cancel, (f, result) => {
                try {
                    f.query_info_finish(result);
                    if (this._art !== art) return;
                    art.gicon = new Gio.FileIcon({ file });
                    this._onChange();
                } catch (e) {
                    // The player named a cover that is not there.
                }
            });
        } else if (url.startsWith('https://')) {
            const message = Soup.Message.new('GET', url);
            if (!message) return;
            this._session.send_and_read_async(message, GLib.PRIORITY_LOW, this._cancel, (session, result) => {
                try {
                    const bytes = session.send_and_read_finish(result);
                    if (message.get_status() !== Soup.Status.OK || bytes.get_size() > MAX_ART || this._art !== art) return;
                    art.gicon = Gio.BytesIcon.new(bytes);
                    this._onChange();
                } catch (e) {
                    if (!this._cancel.is_cancelled()) global.log(`${UUID}: cover: ${e.message}`);
                }
            });
        }
    }

    destroy() {
        this._cancel.cancel();
        this._session.abort();
        this._bus.signal_unsubscribe(this._watch);
        [...this._players.keys()].forEach(n => this._drop(n));
    }
}

// ------------------------------------------------- status of AI tools

// Each file in STATE_DIR/agents is {"name", "state": working|needs|done, "since": unix time, "wm_class"}.
class Agents {
    constructor(onChange, onDone) {
        this._onChange = onChange;
        this._onDone = onDone;
        this._dir = Gio.File.new_for_path(`${STATE_DIR}/agents`);
        GLib.mkdir_with_parents(this._dir.get_path(), 0o700);
        this._states = new Map();
        this.list = [];
        this._monitor = this._dir.monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
        this._monitor.connect('changed', () => this.read());
        this._pending = 0;
        this._generation = 0;
        this._load(true);
    }

    read() {
        if (this._pending) return;
        this._pending = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
            this._pending = 0;
            this._load(false);
            return GLib.SOURCE_REMOVE;
        });
    }

    _load(first) {
        const generation = ++this._generation;
        FileUtils.listDirAsync(this._dir, infos => {
            if (generation !== this._generation) return;
            const names = infos.map(info => info.get_name()).filter(n => n.endsWith('.json'));
            const found = new Map();
            let left = names.length;
            if (!left) this._show(found, first);
            names.forEach(name => Cinnamon.get_file_contents_utf8(this._dir.get_child(name).get_path(), text => {
                if (generation !== this._generation) return;
                try {
                    found.set(name, JSON.parse(text));
                } catch (e) {
                    // Not a status file, or it was removed meanwhile.
                }
                if (--left === 0) this._show(found, first);
            }));
        });
    }

    _show(found, first) {
        const rank = { done: 0, working: 1, needs: 2 };
        const byName = new Map();
        const seen = new Map();
        for (const [file, a] of found) {
            if (!a || !(a.state in rank) || !a.name) continue;
            if (!(now() - a.since < (a.state === 'done' ? DONE_SECONDS : STALE_SECONDS))) continue;
            a.name = String(a.name).slice(0, 24);
            seen.set(file, a.state);
            if (!first && a.state === 'done' && this._states.get(file) !== 'done') this._onDone(a);
            const other = byName.get(a.name);
            if (!other || rank[a.state] > rank[other.state] || (a.state === other.state && a.since < other.since)) byName.set(a.name, a);
        }
        this._states = seen;
        this.list = [...byName.values()].sort((x, y) => rank[y.state] - rank[x.state]);
        this._onChange();
    }

    destroy() {
        this._generation++;
        if (this._pending) GLib.source_remove(this._pending);
        this._pending = 0;
        this._monitor.cancel();
    }
}

function agentText(a) {
    if (a.state === 'needs') return _('%s needs you').format(a.name);
    if (a.state === 'done') return _('%s finished').format(a.name);
    const min = Math.floor((now() - a.since) / 60);
    return min ? _('%s: working for %d min').format(a.name, min) : _('%s: working').format(a.name);
}

function focusWindow(wmClass) {
    if (!wmClass) return;
    const want = String(wmClass).toLowerCase();
    const w = global.get_window_actors().map(a => a.meta_window).reverse()
        .find(x => (x.get_wm_class() || '').toLowerCase().includes(want));
    if (w) Main.activateWindow(w, global.get_current_time());
}

// --------------------------------------------------------------- the pill

class Pill {
    constructor() {
        this._timeouts = new Map();
        this._queue = [];
        this._mode = 'compact';
        this._month = 0;
        this._view = 0;
        this._timerEnd = 0;
        this._peek = null;

        this.settings = new Settings.ExtensionSettings(this, UUID);
        const bind = (key, prop, fn) => this.settings.bind(key, prop, fn);
        bind('place1', 'place1', () => this._later('places', 1500, () => this._setPlaces()));
        bind('place2', 'place2', () => this._later('places', 1500, () => this._setPlaces()));
        bind('rain-alert', 'rainAlert', null);
        bind('show-music', 'showMusic', () => this._render());
        bind('show-calendar', 'showCalendar', () => this._render());
        bind('show-notifications', 'showNotifications', null);
        bind('show-volume', 'showVolume', null);
        bind('show-agents', 'showAgents', () => this._toggleAgents());
        bind('margin-top', 'marginTop', () => this._place(false));
        bind('reserve-space', 'reserveSpace', () => this._addChrome());

        this.actor = new St.Widget({ style_class: 'pill', reactive: true, clip_to_allocation: true,
                                     layout_manager: new Clutter.FixedLayout() });
        this.actor._delegate = this;
        this.actor.connect('button-release-event', () => this._clicked());
        this._addChrome();

        this._clock = new CinnamonDesktop.WallClock();
        this._clockId = this._clock.connect('notify::clock', () => this._timeChanged());
        this._interface = new Gio.Settings({ schema_id: 'org.cinnamon.desktop.interface' });
        this._monitorsId = Main.layoutManager.connect('monitors-changed', () => this._later('place', 200, () => this._place(false)));

        this.music = new Music(() => this._render());
        this.weather = new Weather(() => this._render(), (name, min) => {
            if (this.rainAlert) this.peek({ icon: 'weather-showers', title: _('Rain in about %d min').format(min), body: name, seconds: 8 });
        });
        this._restoreTimer();
        this._toggleAgents();
        this._setPlaces();
        this._hookNotifications();
        this._hookVolume();

        this._every('weather', 900, () => {
            this.weather.refresh();
            return GLib.SOURCE_CONTINUE;
        });
        this._render();
    }

    // ---- small helpers for timeouts
    _later(name, ms, fn) {
        this._stop(name);
        this._timeouts.set(name, GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timeouts.delete(name);
            fn();
            return GLib.SOURCE_REMOVE;
        }));
    }

    _every(name, seconds, fn) {
        this._stop(name);
        const id = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            if (fn() !== GLib.SOURCE_REMOVE) return GLib.SOURCE_CONTINUE;
            if (this._timeouts.get(name) === id) this._timeouts.delete(name);
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.set(name, id);
    }

    _stop(name) {
        if (this._timeouts.has(name)) GLib.source_remove(this._timeouts.get(name));
        this._timeouts.delete(name);
    }

    // The clock tells when the shown time changes.
    _timeChanged() {
        if (this._time() === this._shownTime) return;
        if (this.agents) this.agents.read();
        this._render();
    }

    // While a timer runs only its text changes every second, so buttons are not rebuilt under the mouse.
    _runTimer() {
        if (!this._timerEnd) {
            this._stop('timer');
            return;
        }
        this._every('timer', 1, () => {
            if (now() >= this._timerEnd) {
                this._timerFinished();
                return GLib.SOURCE_REMOVE;
            }
            if (this._timerLabel) this._timerLabel.set_text(mmss(this._timerEnd - now()));
            return GLib.SOURCE_CONTINUE;
        });
    }

    // ---- placing and drawing
    _addChrome() {
        if (this._inChrome) Main.layoutManager.removeChrome(this.actor);
        Main.layoutManager.addChrome(this.actor, { visibleInFullscreen: false, affectsStruts: false });
        if (this._strut) {
            Main.layoutManager.removeChrome(this._strut);
            this._strut.destroy();
            this._strut = null;
        }
        if (this.reserveSpace) {
            this._strut = new St.Widget({ reactive: false });
            Main.layoutManager.addChrome(this._strut, { affectsStruts: true, affectsInputRegion: false });
        }
        this._inChrome = true;
        this._place(false);
    }

    _place(animate) {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor || !this._content) return;
        const panel = Main.panelManager && Main.panelManager.getPanel(monitor.index, 0);
        const top = monitor.y + (panel ? panel.actor.height : 0);
        const [, , width, height] = this._content.get_preferred_size();
        const w = Math.ceil(width) + 2;
        const h = Math.ceil(height) + 2;
        const goal = { x: monitor.x + Math.round((monitor.width - w) / 2), y: top + this.marginTop * global.ui_scale, width: w, height: h };
        this.actor.remove_all_transitions();
        if (animate) {
            this.actor.ease(Object.assign({ duration: 220, mode: Clutter.AnimationMode.EASE_OUT_CUBIC }, goal));
        } else {
            this.actor.set_position(goal.x, goal.y);
            this.actor.set_size(goal.width, goal.height);
        }
        if (this._strut && this._mode === 'compact') {
            this._strut.set_position(monitor.x, top);
            this._strut.set_size(monitor.width, h + 2 * this.marginTop * global.ui_scale);
        }
    }

    _render(changed = false) {
        if (this._destroyed) return;
        this._timerLabel = null;
        this._shownTime = this._time();
        const content = this._mode === 'open' ? this._drawPanel() : this._mode === 'peek' ? this._drawPeek() : this._drawCompact();
        this.actor.destroy_all_children();
        this._content = content;
        this.actor.add_child(content);
        this.actor[this._mode === 'compact' ? 'remove_style_class_name' : 'add_style_class_name']('pill-open');
        if (changed) {
            content.opacity = 0;
            content.ease({ opacity: 255, duration: 200, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
        }
        this._place(changed);
    }

    _setMode(mode) {
        this._mode = mode;
        this._month = 0;
        this._view = 0;
        this._render(true);
    }

    _time(date = GLib.DateTime.new_now_local()) {
        return date.format(this._interface.get_boolean('clock-use-24h') ? '%H:%M' : '%-l:%M %p');
    }

    _timerText(style) {
        this._timerLabel = label(mmss(this._timerEnd - now()), style);
        return this._timerLabel;
    }

    _drawCompact() {
        const parts = [];
        const agents = this.agents ? this.agents.list : [];
        if (agents.length) parts.push(label(`● ${agentText(agents[0])}`, `pill-${agents[0].state}`));
        const track = this.showMusic && this.music.current();
        if (track && track.playing) {
            parts.push(track.art ? new St.Icon({ gicon: track.art, icon_size: 18 }) : icon('audio-x-generic'), label(track.title, 'pill-track'));
        }
        parts.push(label(this._time(), 'pill-bold'));
        if (this._timerEnd) parts.push(icon('alarm', 14), this._timerText(''));
        const w = this.weather.data;
        if (w) {
            parts.push(button(box('pill-row', [icon(weatherLook(w.code, w.day)[0]), label(`${Math.round(w.temp)}°`)]),
                () => this._nextForecast(), 'pill-weather-small'));
        }
        return box('pill-compact', parts);
    }

    _drawPeek() {
        const p = this._peek;
        const parts = [p.gicon ? new St.Icon({ gicon: p.gicon, icon_size: 24, y_align: Clutter.ActorAlign.CENTER }) : icon(p.icon, 22)];
        if (p.level !== undefined) {
            const bar = new St.Widget({ style_class: 'pill-bar', y_align: Clutter.ActorAlign.CENTER, layout_manager: new Clutter.FixedLayout() });
            const fill = new St.Widget({ style_class: 'pill-bar-fill' });
            fill.set_width(Math.round(180 * global.ui_scale * Math.min(1, Math.max(0, p.level / 100))));
            bar.add_child(fill);
            parts.push(bar, label(`${Math.round(p.level)}%`));
        } else {
            parts.push(box('', [label(p.title, 'pill-title'), p.body ? label(p.body, 'pill-body') : null], true));
        }
        return box('pill-peek', parts);
    }

    _drawPanel() {
        const rows = [];
        const w = this.weather.data;
        if (w && this._view) return this._drawForecast(w);
        const date = GLib.DateTime.new_now_local();
        const spacer = () => new St.Widget({ x_expand: true });

        const head = box('pill-row', [box('', [label(this._time(date), 'pill-time'), label(date.format(_('%A, %-d %B')), 'pill-dim')], true), spacer()]);
        if (w) head.add(this._weatherButton(w), { y_fill: false, y_align: St.Align.MIDDLE });
        rows.push(head);
        if (w) {
            rows.push(this._hourCells(w.hours, time => this._time(GLib.DateTime.new_from_unix_local(time))));
            rows.push(box('pill-row', [this._placeName(w), spacer(), label('Open-Meteo.com', 'pill-dim')]));
        }

        if (this.showCalendar) rows.push(this._drawCalendar(date));

        const track = this.showMusic && this.music.current();
        if (track) {
            const call = method => () => track.proxy[`${method}Remote`]();
            rows.push(box('pill-row', [
                track.art ? new St.Icon({ gicon: track.art, icon_size: 44 }) : icon('audio-x-generic', 32),
                box('', [label(track.title, 'pill-track pill-bold'), label(track.artist, 'pill-track pill-dim')], true), spacer(),
                button(icon('media-skip-backward'), call('Previous')),
                button(icon(track.playing ? 'media-playback-pause' : 'media-playback-start'), call('PlayPause')),
                button(icon('media-skip-forward'), call('Next'))]));
        }

        if (this._timerEnd) {
            rows.push(box('pill-row', [icon('alarm'), this._timerText('pill-bold'), spacer(),
                button(_('+5 min'), () => this._setTimer(this._timerEnd + 300)), button(_('Stop'), () => this._setTimer(0))]));
        } else {
            rows.push(box('pill-row', [icon('alarm'), label(_('Timer'), 'pill-dim'), spacer(),
                ...[5, 15, 30, 60].map(m => button(_('%d min').format(m), () => this._setTimer(now() + m * 60)))]));
        }

        (this.agents ? this.agents.list : []).forEach(a => rows.push(box('pill-row', [
            label(`● ${agentText(a)}`, `pill-${a.state}`), spacer(), a.wm_class ? button(_('Show'), () => focusWindow(a.wm_class)) : null])));
        return box('pill-panel', rows, true);
    }

    // ---- forecast: a click on the weather shows 3 days in detail, the next one 7 days, the third one closes it
    _nextForecast() {
        const view = this._mode === 'open' ? (this._view + 1) % 3 : 1;
        if (this._mode !== 'open') {
            this._setMode('open');
            this._watchPointer();
        }
        this._showForecast(view);
    }

    _showForecast(view) {
        this._view = view;
        this._away = -4; // the pill may have moved away from under the mouse
        this._render(true);
    }

    _weatherButton(w) {
        const [name, text] = weatherLook(w.code, w.day);
        return button(box('pill-row', [icon(name, 32), box('', [label(`${Math.round(w.temp)}°  ${text}`, 'pill-bold'),
            label(`${w.humidity}%  ·  ${_('%d m/s').format(Math.round(w.wind))}`, 'pill-dim')], true)]),
        () => this._nextForecast(), 'pill-weather');
    }

    _placeName(w) {
        return this.weather.places.length > 1 ? button(`${w.name}  ⇄`, () => this.weather.next()) : label(w.name, 'pill-dim');
    }

    _hourCells(hours, time) {
        return box('pill-row', hours.map(h => {
            const cell = [label(time(h.time), 'pill-dim'), icon(weatherLook(h.code, h.day)[0], 18),
                          label(`${Math.round(h.temp)}°`), label(`${h.rain === null ? '–' : h.rain}%`, 'pill-working')];
            cell.forEach(c => { c.x_align = Clutter.ActorAlign.CENTER; });
            const hour = box('pill-hour', cell, true);
            hour.x_expand = true;
            return hour;
        }));
    }

    _drawForecast(w) {
        const spacer = () => new St.Widget({ x_expand: true });
        const local = time => GLib.DateTime.new_from_unix_utc(time + w.offset);
        const clock = time => this._time(local(time));
        const title = (day, format) => {
            const text = local(day.time).format(format);
            return text.charAt(0).toUpperCase() + text.slice(1);
        };
        // The stored forecast may still begin with yesterday just after midnight.
        const days = w.days.filter(d => d.time + 86400 > now());
        const isToday = d => d.time <= now();
        const rain = d => `${d.rain === null ? '–' : d.rain}%  ·  ${_('%s mm').format(String(Math.round((d.mm || 0) * 10) / 10))}`;
        const range = d => `${Math.round(d.max)}° / ${Math.round(d.min)}°`;
        const end = l => {
            l.x_align = Clutter.ActorAlign.END;
            return l;
        };

        const rows = [box('pill-row', [button(icon('go-previous'), () => this._showForecast(0)), this._placeName(w), spacer(), this._weatherButton(w)])];
        if (this._view === 1) {
            days.slice(0, 3).forEach(d => {
                const [name, text] = weatherLook(d.code);
                const facts = [_('Wind %d m/s, gusts %d').format(Math.round(d.wind), Math.round(d.gusts))];
                if (d.sunset > d.sunrise) facts.push(`☀ ${clock(d.sunrise)} – ${clock(d.sunset)}`);
                const hours = this._hourCells(d.blocks, clock);
                hours.get_children().forEach((cell, i) => { cell.opacity = d.blocks[i].time + 10800 <= now() ? 110 : 255; });
                rows.push(box('pill-forecast-day', [
                    box('pill-row', [icon(name, 28), box('', [label(isToday(d) ? _('Today') : title(d, _('%A, %-d %B')), 'pill-bold'), label(text, 'pill-dim')], true),
                        spacer(), box('', [end(label(range(d), 'pill-bold')), end(label(rain(d), 'pill-working'))], true)]),
                    label(facts.join('   ·   '), 'pill-dim'), hours], true));
            });
        } else {
            rows.push(box('pill-forecast-week', days.map(d => {
                const [name, text] = weatherLook(d.code);
                return box('pill-row', [label(isToday(d) ? _('Today') : title(d, '%a %-d'), 'pill-col-day pill-bold'), icon(name, 20), label(text, 'pill-col-text pill-dim'),
                    spacer(), label(rain(d), 'pill-col-rain pill-working'), label(_('%d m/s').format(Math.round(d.wind)), 'pill-col-wind pill-dim'),
                    label(range(d), 'pill-col-temp pill-bold')]);
            }), true));
        }
        rows.push(box('pill-row', [button(this._view === 1 ? _('7 days') : _('3 days'), () => this._showForecast(3 - this._view)),
            spacer(), label('Open-Meteo.com', 'pill-dim')]));
        return box('pill-panel', rows, true);
    }

    // One month, weeks as rows. The arrows change the month, a click on its name goes back to today.
    _drawCalendar(today) {
        const go = step => () => {
            this._month = step ? this._month + step : 0;
            this._render(true);
        };
        const first = GLib.DateTime.new_local(today.get_year(), today.get_month(), 1, 0, 0, 0).add_months(this._month);
        const title = first.format('%OB %Y');
        const spacer = () => new St.Widget({ x_expand: true });
        const rows = [box('pill-row', [button(icon('go-previous'), go(-1)), spacer(),
            button(label(title.charAt(0).toUpperCase() + title.slice(1), 'pill-bold'), go(0)), spacer(), button(icon('go-next'), go(1))])];

        // GLib counts Monday = 1 to Sunday = 7, the week start setting counts Sunday = 0.
        const lead = (first.get_day_of_week() - Cinnamon.util_get_week_start() + 7) % 7;
        const start = first.add_days(-lead);
        const week = i => [0, 1, 2, 3, 4, 5, 6].map(d => start.add_days(i * 7 + d));
        const cell = (text, style) => {
            const l = label(text, `pill-day ${style}`);
            l.x_expand = true;
            l.x_align = Clutter.ActorAlign.CENTER;
            return l;
        };
        rows.push(box('pill-week', week(0).map(d => cell(d.format('%a').slice(0, 2), 'pill-dim'))));
        const weeks = Math.ceil((lead + first.add_months(1).add_days(-1).get_day_of_month()) / 7);
        for (let i = 0; i < weeks; i++) {
            rows.push(box('pill-week', week(i).map(d => {
                const isToday = d.format('%F') === today.format('%F');
                const other = d.get_month() !== first.get_month();
                return cell(d.get_day_of_month(), isToday ? 'pill-today' : other ? 'pill-other' : d.get_day_of_week() > 5 ? 'pill-dim' : '');
            })));
        }
        return box('pill-calendar', rows, true);
    }

    // ---- opening, closing and short messages
    _clicked() {
        if (this._mode === 'peek') {
            const p = this._peek;
            this._endPeek(true);
            if (p.click) p.click();
        } else {
            this._setMode(this._mode === 'open' ? 'compact' : 'open');
            if (this._mode === 'compact') this._nextPeek();
            else this._watchPointer();
        }
        return Clutter.EVENT_STOP;
    }

    _pointerInside() {
        const [x, y] = global.get_pointer();
        const a = this.actor;
        return x >= a.x && x < a.x + a.width && y >= a.y && y < a.y + a.height;
    }

    // Close the open pill when the mouse has been away for 1.5 seconds. The pointer is asked for directly,
    // because hover is not reliable after a button under the mouse was replaced.
    _watchPointer() {
        this._away = 0;
        this._stop('leave');
        this._timeouts.set('leave', GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            this._away = this._pointerInside() ? 0 : this._away + 1;
            if (this._mode === 'open' && this._away < 3) return GLib.SOURCE_CONTINUE;
            this._timeouts.delete('leave');
            if (this._mode === 'open') {
                this._setMode('compact');
                this._nextPeek();
            }
            return GLib.SOURCE_REMOVE;
        }));
    }

    canPeek() {
        const monitor = Main.layoutManager.primaryMonitor;
        return this._mode !== 'open' && !!monitor && !monitor.inFullscreen;
    }

    // p: icon or gicon, title, body or level, seconds, click, key. The same key replaces the message on screen.
    peek(p) {
        if (this._mode === 'peek' && p.key && this._peek.key === p.key) {
            this._peek = p;
            this._render();
            this._later('peek', p.seconds * 1000, () => this._endPeek());
            return;
        }
        if (p.key) {
            this._queue.unshift(p);
            if (this._mode === 'peek') this._endPeek(true);
        } else {
            this._queue.push(p);
        }
        this._nextPeek();
    }

    _nextPeek() {
        if (this._mode !== 'compact' || !this._queue.length) return;
        this._peek = this._queue.shift();
        this._setMode('peek');
        this._later('peek', this._peek.seconds * 1000, () => this._endPeek());
    }

    _endPeek(force = false) {
        this._stop('peek');
        if (this._mode !== 'peek') return;
        if (!force && this._pointerInside() && this._peek.level === undefined && !this._peek.held) {
            this._peek.held = true;
            this._later('peek', 3000, () => this._endPeek());
            return;
        }
        this._setMode('compact');
        this._nextPeek();
    }

    // ---- timer
    // The end time is kept in the runtime folder, so the timer survives a restart of Cinnamon.
    _setTimer(end) {
        this._timerEnd = end;
        GLib.mkdir_with_parents(STATE_DIR, 0o700);
        const file = Gio.File.new_for_path(TIMER_FILE);
        file.replace_contents_bytes_async(new GLib.Bytes(new TextEncoder().encode(String(end))), null, false,
            Gio.FileCreateFlags.NONE, null, (f, result) => {
                try {
                    f.replace_contents_finish(result);
                } catch (e) {
                    global.logError(e);
                }
            });
        this._runTimer();
        this._render();
    }

    _restoreTimer() {
        Cinnamon.get_file_contents_utf8(TIMER_FILE, text => {
            const end = parseInt(text);
            if (this._destroyed || this._timerEnd || !(end > now())) return;
            this._timerEnd = end;
            this._runTimer();
            this._render();
        });
    }

    _timerFinished() {
        this._setTimer(0);
        Main.soundManager.play('notification');
        this.peek({ icon: 'alarm', title: _('Time is up'), body: this._time(), seconds: 20 });
    }

    // ---- AI tools and weather settings
    _toggleAgents() {
        if (this.agents) this.agents.destroy();
        this.agents = null;
        if (this.showAgents) {
            this.agents = new Agents(() => this.agents && this._render(), a => this.peek({
                icon: 'emblem-ok', title: agentText(a), seconds: 6, click: () => focusWindow(a.wm_class) }));
        }
        this._render();
    }

    _setPlaces() {
        this.weather.setPlaces([this.place1 || '', this.place2 || '']);
    }

    // ---- notifications: show simple ones here instead of in the corner
    _hookNotifications() {
        const tray = Main.messageTray;
        const pill = this;
        const original = tray._showNotification;
        this._trayHook = function () {
            const n = this._notificationQueue[0];
            if (!pill.showNotifications || !pill.canPeek() || n.urgency === MessageTray.Urgency.CRITICAL || n._actionArea) {
                return original.apply(this, arguments);
            }
            this._notificationQueue.shift();
            if (!n.silent || n.urgency >= MessageTray.Urgency.HIGH) Main.soundManager.play('notification');
            const text = n._bodyUrlHighlighter ? n._bodyUrlHighlighter.actor.clutter_text.get_text() : '';
            let alive = true;
            n.connect('destroy', () => { alive = false; });
            pill.peek({ icon: 'mail-unread', gicon: n._icon && n._icon.gicon, title: n._titleLabel.clutter_text.get_text(),
                        body: text.replace(/\s+/g, ' ').trim().slice(0, 160),
                        seconds: this.settings.get_int('notification-duration'),
                        click: () => { if (alive) n.emit('clicked'); } });
            // The same ending as in Cinnamon's own _hideNotificationCompleted().
            if (MessageTray.extensionsHandlingNotifications > 0) this.emit('notify-applet-update', n);
            else if (n.isTransient) n.destroy(MessageTray.NotificationDestroyedReason.EXPIRED);
            if (this._notificationQueue.length) this._updateState();
            return undefined;
        };
        tray._showNotification = this._trayHook;
        this._unhookTray = () => { if (tray._showNotification === this._trayHook) delete tray._showNotification; };
    }

    // ---- volume and brightness
    _hookVolume() {
        const osd = Main.osdWindowManager;
        const original = osd.show;
        this._osdHook = (monitorIndex, gicon, text, level, convert) => {
            if (!this.showVolume || !this.canPeek() || level === undefined || level === null) {
                original.call(osd, monitorIndex, gicon, text, level, convert);
                return;
            }
            this.peek({ key: 'level', gicon, level, seconds: 1.5 });
        };
        osd.show = this._osdHook;
        this._unhookOsd = () => { if (osd.show === this._osdHook) delete osd.show; };
    }

    destroy() {
        this._destroyed = true;
        this._unhookTray();
        this._unhookOsd();
        [...this._timeouts.keys()].forEach(n => this._stop(n));
        this._clock.disconnect(this._clockId);
        Main.layoutManager.disconnect(this._monitorsId);
        this.weather.destroy();
        this.music.destroy();
        if (this.agents) this.agents.destroy();
        this.settings.finalize();
        if (this._strut) {
            Main.layoutManager.removeChrome(this._strut);
            this._strut.destroy();
        }
        Main.layoutManager.removeChrome(this.actor);
        this.actor.destroy();
    }
}

var pill = null;

function init() {
}

function enable() {
    pill = new Pill();
}

function disable() {
    if (pill) pill.destroy();
    pill = null;
}
