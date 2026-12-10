// M3 Island: a dynamic-island style header for Cinnamon.
// Closed it shows the keyboard language, the clock and the notification count; hover to open it and
// scroll to flip pages (music, microphone / camera / VPN, Gemini timer, calendar, system, clipboard, notifications).
// Works on its own. When the M3 Mint Dock is running too, it shares the dock's notification list, clipboard
// history and on-screen keyboard so the two always agree.

const St = imports.gi.St;
const Clutter = imports.gi.Clutter;
const GLib = imports.gi.GLib;
const Gio = imports.gi.Gio;
const Pango = imports.gi.Pango;
const Meta = imports.gi.Meta;
const Cairo = imports.cairo;
const Main = imports.ui.main;
const Settings = imports.ui.settings;

let island = null;
let meta = null;

const KB_LANG = {
    us: 'EN', gb: 'EN', au: 'EN', ca: 'EN', ie: 'EN', nz: 'EN', in: 'EN', za: 'EN', de: 'DE', at: 'DE', ch: 'DE',
    fr: 'FR', be: 'FR', es: 'ES', latam: 'ES', pt: 'PT', br: 'PT', it: 'IT', ru: 'RU', ua: 'UK', pl: 'PL', cz: 'CS',
    sk: 'SK', jp: 'JA', kr: 'KO', cn: 'ZH', tw: 'ZH', se: 'SV', no: 'NO', dk: 'DA', fi: 'FI', nl: 'NL', gr: 'EL',
    tr: 'TR', il: 'HE', ara: 'AR', hu: 'HU', ro: 'RO', bg: 'BG', rs: 'SR', hr: 'HR', si: 'SL', ee: 'ET', lv: 'LV', lt: 'LT',
};
const PRIV_COL = { mic: '#ff3b5c', cam: '#8a3cff', vpn: '#3d7bff' };
const PRIV_OFF = '#ff8a3d';
const BG_PAD = 16;   // room around the island for its painted shadow
// Linux Mint system colours: [on a dark island, on a light island] (same as the M3 Mint Dock)
const ACCENTS = {
    green: ['#9fc283', '#5a8a3e'], aqua: ['#6cc4d4', '#2a8a9c'], blue: ['#6aa4e8', '#2f68b8'], brown: ['#c29a7e', '#8a5a3c'],
    grey: ['#a8acb0', '#5d6166'], orange: ['#f3a060', '#c8651a'], pink: ['#f08cc0', '#c2447f'], purple: ['#b894e8', '#7a47c0'],
    red: ['#f0766f', '#c0312b'], sand: ['#d1b48c', '#a8845a'], teal: ['#5cc7b0', '#1f8a76'],
};
const KEYS = ['badge-accent', 'shape', 'pill-len', 'open-size', 'island-color', 'bg-color', 'page-weather', 'page-clock', 'weather-location', 'weather-unit', 'show-chip', 'accent-mode', 'accent-color', 'scale', 'position', 'top-gap', 'dodge', 'fullscreen', 'show-lang', 'show-count',
    'time-format', 'open-delay', 'slot-left', 'slot-right', 'page-music', 'page-sensors', 'page-timer', 'page-calendar', 'page-system', 'page-clip', 'page-notif'];

function unpackVariant(v) {
    if (!(v instanceof GLib.Variant)) return v;
    let t = v.get_type_string();
    if (t === 'v') return unpackVariant(v.get_variant());
    if (t[0] === '(') {
        let r = [];
        for (let i = 0; i < v.n_children(); i++) r.push(unpackVariant(v.get_child_value(i)));
        return r;
    }
    if (t.startsWith('a{')) {
        let o = {};
        for (let i = 0; i < v.n_children(); i++) {
            let e = v.get_child_value(i);
            o[unpackVariant(e.get_child_value(0))] = unpackVariant(e.get_child_value(1));
        }
        return o;
    }
    if (t[0] === 'a') {
        let r = [];
        for (let i = 0; i < v.n_children(); i++) r.push(unpackVariant(v.get_child_value(i)));
        return r;
    }
    return v.unpack();
}

function parseColor(s, fallback) {
    let m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(String(s || ''));
    if (m) return [+m[1], +m[2], +m[3]];
    m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(s || '').trim());
    if (m) return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
    return fallback;
}

class M3Island {
    constructor() {
        this._destroyed = false;
        this._deb = {};
        this._sigs = [];
        this._st = {};
        this._notifs = [];
        this._clipHist = [];
        this._priv = { mic: false, cam: false, vpn: false, muted: false, micApps: [], camApps: [] };
        this._key = 'music';

        this._settings = new Settings.ExtensionSettings(this, meta.uuid);
        for (let k of KEYS) {
            try { this._settings.bind(k, 's_' + k.replace(/-/g, '_'), () => this._onSetting(k)); } catch (e) { global.logError('M3 Island: setting ' + k + ': ' + e); }
        }
        this._clipboard = St.Clipboard.get_default();
        try { this._iface = new Gio.Settings({ schema_id: 'org.cinnamon.desktop.interface' }); } catch (e) { this._iface = null; }

        for (let k of ['timer-state', 'alarm-state']) {   // saved timer / alarm, so they survive a Cinnamon restart
            try { this._settings.bind(k, 's_' + k.replace(/-/g, '_'), null); } catch (e) {}
        }
        try {
            this._clkLoad();
            this._build();
            this._style();
            this._clock();
            this._kb();
            this._count();
            this._startWatchers();
        } catch (e) {
            // never leave a half-built island on screen: take down whatever was set up, then report
            try { this.destroy(); } catch (e2) {}
            throw e;
        }
    }

    // ---------- helpers ----------
    _g(k) { let v = this['s_' + k.replace(/-/g, '_')]; return v; }
    _sc(n) { let s = Number(this._g('scale')) || 1; return Math.round(n * Math.max(0.8, Math.min(1.6, s))); }

    _debounce(key, ms, fn) {
        if (this._deb[key]) GLib.source_remove(this._deb[key]);
        this._deb[key] = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._deb[key] = 0;
            if (!this._destroyed) { try { fn(); } catch (e) { global.logError('M3 Island: ' + key + ': ' + e); } }
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelDeb(key) { if (this._deb[key]) { GLib.source_remove(this._deb[key]); this._deb[key] = 0; } }

    _connect(obj, sig, fn) {
        try { this._sigs.push([obj, obj.connect(sig, fn)]); } catch (e) {}
    }

    _run(argv, cb) {
        try {
            let p = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            p.communicate_utf8_async(null, null, (proc, res) => {
                try { let [, out] = proc.communicate_utf8_finish(res); cb(proc.get_successful(), out || ''); } catch (e) { cb(false, ''); }
            });
        } catch (e) { cb(false, ''); }
    }

    _read(path) {
        try {
            let [ok, b] = GLib.file_get_contents(path);
            return ok ? new TextDecoder().decode(b).trim() : null;
        } catch (e) { return null; }
    }

    // The M3 Mint Dock, when it's running alongside
    _dock() {
        let d = null;
        try { d = global.m3MintDock; } catch (e) {}
        return d && !d._destroyed ? d : null;
    }

    // Colours: island background from the settings, text picked to read on it
    _colors() {
        let mode = this._g('island-color') || 'black';
        let bg = mode === 'white' ? [255, 255, 255] : mode === 'dock' ? (this._dockColors() || [0, 0, 0])
            : mode === 'custom' ? parseColor(this._g('bg-color'), [0, 0, 0]) : [0, 0, 0];
        let acc = this._g('accent-mode') === 'custom' ? parseColor(this._g('accent-color'), [138, 180, 248]) : this._themeAccent(bg);
        let lum = (0.2126 * bg[0] + 0.7152 * bg[1] + 0.0722 * bg[2]) / 255;
        let f = lum > 0.55 ? [28, 27, 31] : [255, 255, 255];
        let rgba = (c, a) => 'rgba(' + c[0] + ', ' + c[1] + ', ' + c[2] + ', ' + a + ')';
        this._c = { bgRgb: bg, bg: rgba(bg, 1), fg: rgba(f, 1), dim: rgba(f, 0.72), faint: rgba(f, 0.5), dots: rgba(f, 0.28),
                    acc: rgba(acc, 1), accRgb: acc, fgRgb: f, light: lum > 0.55 };
        return this._c;
    }

    // The theme's accent: the M3 Mint Dock's when it's running, otherwise your Mint system colour
    _themeAccent(bg) {
        let d = this._dock();
        if (d) {
            try { let c = parseColor(d._trayShotColors()[0], null); if (c) return c; } catch (e) {}
        }
        let name = '';
        try { name = this._iface ? this._iface.get_string('gtk-theme') || '' : ''; } catch (e) {}
        let m = name.toLowerCase().match(/-(aqua|blue|brown|grey|orange|pink|purple|red|sand|teal)$/);
        let lum = (0.2126 * bg[0] + 0.7152 * bg[1] + 0.0722 * bg[2]) / 255;
        return parseColor((ACCENTS[m ? m[1] : 'green'] || ACCENTS.green)[lum > 0.55 ? 1 : 0], [159, 194, 131]);
    }

    // The dock's own panel colour, read from its theme (hidden sample widgets styled like the dock's header pill)
    _dockColors() {
        let d = this._dock();
        if (!d || typeof d._withTheme !== 'function' || !this.actor) return null;
        try {
            if (!this._probe) {
                this._probe = new St.BoxLayout();
                this._probe.visible = false;
                this._probeSeg = new St.BoxLayout();
                this._probe.add_child(this._probeSeg);
                this.actor.add_child(this._probe);
            }
            this._probe.style_class = d._withTheme('silver-dock-tray');
            this._probeSeg.style_class = 'silver-dock-seg';
            let c = this._probeSeg.get_theme_node().get_background_color();
            return c && c.alpha > 0 ? [c.red, c.green, c.blue] : null;
        } catch (e) { return null; }
    }

    // Restyle when the theme changes (dock theme switch or a new Mint colour)
    _accentCheck() {
        if (!this._c) return;
        let dockBg = this._g('island-color') === 'dock';
        if (this._g('accent-mode') === 'custom' && !dockBg) return;
        let bg = dockBg ? (this._dockColors() || [0, 0, 0]) : this._c.bgRgb;
        let acc = this._g('accent-mode') === 'custom' ? this._c.accRgb : this._themeAccent(bg);
        if (acc.join(',') === this._c.accRgb.join(',') && bg.join(',') === this._c.bgRgb.join(',')) return;
        this._style();
        for (let e of [this.earL, this.earR]) e.queue_repaint();
        this._place();
    }

    // ---------- the island ----------
    _build() {
        this._open = false;
        this._hidden = false;
        // Everything inside the island is placed by hand (fixed layout): the island's size is the only thing that
        // decides how big it is, so its contents can never push it wider or spill outside it
        this.root = new St.Widget({ reactive: true, track_hover: true });
        // the island's shape (and the pill's shadow) is painted, not styled: its corners are worked out from the
        // size on every frame, so they're always right while it grows, shrinks or settles
        this.bgArea = new St.DrawingArea();
        this.bgArea.connect('repaint', (a) => this._paintBg(a));
        this.root.add_child(this.bgArea);
        this.inner = new St.Widget();
        this.inner.clip_to_allocation = true;

        this.bar = new St.Widget();   // placed by hand in _layoutInside (the clock never moves)
        this.langLbl = new St.Label({ text: 'EN' });
        this.langBtn = this._btn(this.langLbl, () => this._nextLayout());
        this.timeLbl = new St.Label({ text: '' });
        this.timeBtn = this._btn(this.timeLbl, () => this._show('calendar'));
        this.timeRef = new St.Label({ text: '' });   // hidden: only used to measure the widest time (see _clockRefW)
        this.timeRef.visible = false;
        this.bell = this._drawn('bell', 18);
        this.badge = new St.BoxLayout();
        this.badge.y_align = Clutter.ActorAlign.CENTER;
        this.badgeLbl = new St.Label({ text: '0' });
        this.badgeLbl.x_expand = true; this.badgeLbl.y_expand = true;
        this.badgeLbl.x_align = Clutter.ActorAlign.CENTER; this.badgeLbl.y_align = Clutter.ActorAlign.CENTER;
        this.badge.add_child(this.badgeLbl);
        let bellBox = new St.BoxLayout();
        bellBox.add_child(this.bell);
        bellBox.add_child(this.badge);
        this.bellBtn = this._btn(bellBox, () => this._show('notif'));
        // mail: the same envelope as the M3 Mint Dock header, with a bubble just like the bell's
        this.mailIc = this._drawn('mail', 18);
        this.mailBadge = new St.BoxLayout();
        this.mailBadge.y_align = Clutter.ActorAlign.CENTER;
        this.mailBadgeLbl = new St.Label({ text: '0' });
        this.mailBadgeLbl.x_expand = true; this.mailBadgeLbl.y_expand = true;
        this.mailBadgeLbl.x_align = Clutter.ActorAlign.CENTER; this.mailBadgeLbl.y_align = Clutter.ActorAlign.CENTER;
        this.mailBadge.add_child(this.mailBadgeLbl);
        let mailBox = new St.BoxLayout();
        mailBox.add_child(this.mailIc);
        mailBox.add_child(this.mailBadge);
        this.mailBtn = this._btn(mailBox, () => this._openMail());
        this.mailBtn.visible = false;
        // the clock lives in its own full-width box that centres it (Cinnamon does the centring, snapped to whole
        // pixels); while the island animates, that box is simply held still on screen
        this.clockBox = new St.Widget({ layout_manager: new Clutter.BinLayout() });
        this.bar.add_child(this.clockBox);
        this.clockBox.add_child(this.timeBtn);
        this.bar.add_child(this.timeRef);
        this.timeBtn.x_expand = true; this.timeBtn.y_expand = true;
        this.timeBtn.x_align = Clutter.ActorAlign.CENTER; this.timeBtn.y_align = Clutter.ActorAlign.CENTER;
        for (let a of [this.langBtn, this.timeBtn, this.bellBtn, this.mailBtn]) {
            if (a !== this.timeBtn) this.bar.add_child(a);
            // never re-place things from inside Cinnamon's layout pass; do it just after
            a.connect('notify::width', () => this._debounce('layin', 15, () => this._layoutInside()));
            a.connect('notify::visible', () => this._debounce('layin', 15, () => this._layoutInside()));
        }
        for (let l of [this.langLbl, this.timeLbl, this.badgeLbl, this.mailBadgeLbl, this.timeRef]) { l.clutter_text.ellipsize = Pango.EllipsizeMode.NONE; l.y_align = Clutter.ActorAlign.CENTER; }

        // The open content has a fixed size and is only slid to stay centred while the island grows or shrinks,
        // so nothing inside it is re-laid-out on every animation frame
        this.body = new St.BoxLayout({ vertical: true });
        this.body.visible = false;
        this.holder = new St.Widget({ layout_manager: new Clutter.BinLayout() });
        this.holder.x_expand = true; this.holder.y_expand = true;
        this.holder.clip_to_allocation = true;
        this.dots = new St.BoxLayout();
        this.dots.x_align = Clutter.ActorAlign.CENTER;
        this.body.add_child(this.holder);
        this.body.add_child(this.dots);
        this.inner.add_child(this.bar);
        this.inner.add_child(this.body);
        this.root.add_child(this.inner);
        let fit = () => {
            let w = this.root.width, h = this.root.height, m = this._sc(BG_PAD);
            this.bgArea.set_position(-m, -m);
            this.bgArea.set_size(w + 2 * m, h + 2 * m);
            this.bgArea.queue_repaint();
            this.inner.set_size(w, h);
            this.bar.width = w;
        };
        this.root.connect('notify::width', fit);
        this.root.connect('notify::height', fit);

        // the outer actor: [ear][island][ear]; the ears curve the notch into the top edge of the screen
        this.actor = new St.BoxLayout();
        this.earL = new St.DrawingArea();
        this.earR = new St.DrawingArea();
        this.earL.connect('repaint', (a) => this._paintEar(a, false));
        this.earR.connect('repaint', (a) => this._paintEar(a, true));
        // timer / alarm chip beside the closed island; an invisible twin on the other side keeps the island centred
        this.chipPad = new St.Widget();
        this.chipPad.visible = false;
        this.chip = new St.BoxLayout({ reactive: true, track_hover: true });
        this.chip.visible = false;
        this.chipIc = new St.DrawingArea();
        this.chipIc._name = 'timer';
        this.chipIc._col = [43, 7, 9];
        this.chipIc.y_align = Clutter.ActorAlign.CENTER;
        this.chipIc.connect('repaint', (a) => this._paint(a, a._name));
        this.chipLbl = new St.Label({ text: '' });
        this.chipLbl.y_align = Clutter.ActorAlign.CENTER;
        this.chipLbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this.chip.add_child(this.chipIc);
        this.chip.add_child(this.chipLbl);
        this.chip.connect('button-press-event', (a, ev) => {
            if (ev.get_button() !== 1) return Clutter.EVENT_PROPAGATE;
            this._squish(this.chip);
            if (this._ringing) this._ringStop();
            else this._show('clock');
            return Clutter.EVENT_STOP;
        });
        this.chip.connect('notify::width', () => { if (this.chip.visible) this.chipPad.width = this.chip.width + this._sc(8); });
        for (let e of [this.chipPad, this.earL, this.root, this.earR, this.chip]) { e.y_align = Clutter.ActorAlign.START; this.actor.add_child(e); }

        this.root.connect('notify::hover', () => this._hover());
        this.root.connect('scroll-event', (a, ev) => this._scroll(ev));
        this.root.connect('button-press-event', (a, ev) => {
            if (ev.get_button() !== 3) return Clutter.EVENT_PROPAGATE;
            let argv = GLib.find_program_in_path('xlet-settings') ? ['xlet-settings', 'extension', meta.uuid] : ['cinnamon-settings', 'extensions'];
            try { Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE); } catch (e) {}
            return Clutter.EVENT_STOP;
        });
        let resize = () => this._debounce('size', 30, () => { if (!this._open) this._size(false); });
        this._resizeClosed = resize;
        for (let a of [this.langBtn, this.timeBtn, this.bellBtn, this.mailBtn]) this._connect(a, 'notify::width', resize);
        this._buildSlots();
        this._connect(this.actor, 'notify::width', () => this._place());

        this._addChrome();
    }

    _addChrome() {
        try { Main.layoutManager.removeChrome(this.actor); } catch (e) {}
        Main.layoutManager.addChrome(this.actor, { affectsStruts: false, visibleInFullscreen: !!this._g('fullscreen') });
    }

    _btn(child, onClick, pad) {
        let b = new St.BoxLayout({ style_class: 'm3isl-btn', reactive: true, track_hover: true });
        b.y_align = Clutter.ActorAlign.CENTER;
        if (pad !== undefined) b.style = 'padding: ' + this._sc(pad) + 'px;';
        b.add_child(child);
        b.connect('button-press-event', (a, ev) => {
            if (ev.get_button() !== 1) return Clutter.EVENT_PROPAGATE;
            this._squish(b);
            onClick(b);
            return Clutter.EVENT_STOP;
        });
        return b;
    }

    _squish(a) {
        if (typeof a.ease !== 'function') return;
        a.set_pivot_point(0.5, 0.5);
        a.ease({ scale_x: 0.92, scale_y: 0.92, duration: 90, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                 onComplete: () => a.ease({ scale_x: 1, scale_y: 1, duration: 320, mode: Clutter.AnimationMode.EASE_OUT_BACK }) });
    }

    _style() {
        let c = this._colors(), sc = (n) => this._sc(n);
        this.barH = sc(32);
        this.bar.height = this.barH;
        this.bar.style = 'padding: 0 ' + sc(6) + 'px;';
        this.body.style = 'padding: ' + sc(4) + 'px ' + sc(16) + 'px ' + sc(8) + 'px ' + sc(16) + 'px; spacing: ' + sc(6) + 'px;';
        this.body.set_size(this._openW(), sc(184));
        this.body.set_position(Math.round((this.root.width - this._openW()) / 2), this.barH);
        this.dots.style = 'spacing: ' + sc(5) + 'px;';
        let bh = 'height: ' + sc(26) + 'px;';
        this.langBtn.style = 'padding: 0 ' + sc(6) + 'px; ' + bh;
        this.langLbl.style = 'font-size: ' + sc(13) + 'px; font-weight: bold; color: ' + c.fg + ';';
        this.timeBtn.style = 'padding: 0 ' + sc(6) + 'px; ' + bh;
        this.timeLbl.style = 'font-size: ' + sc(17) + 'px; font-weight: bold; color: ' + c.fg + ';';
        this.bellBtn.style = 'padding: 0 ' + sc(4) + 'px 0 ' + sc(6) + 'px; ' + bh;
        this.bell.set_size(sc(18), sc(18));
        this.bell.queue_repaint();
        let [sl, sr] = this._slotKinds();
        this.langBtn.visible = (sl === 'lang' || sr === 'lang') && this._g('show-lang') !== false;
        this.bellBtn.visible = sl === 'bell' || sr === 'bell';
        this.mailBtn.visible = sl === 'mail' || sr === 'mail';
        this.mailBtn.style = this.bellBtn.style;
        this.mailIc.set_size(sc(18), sc(18));
        this.mailIc.queue_repaint();
        this.mailBadge.visible = this.badge.visible;
        for (let b of [this._slotL, this._slotR]) {
            if (!b) continue;
            b.style = 'padding: 0 ' + sc(5) + 'px; spacing: ' + sc(2) + 'px; ' + bh;
            if (b._ic) { b._ic.set_size(sc(17), sc(17)); b._ic.queue_repaint(); }
            if (b._num) b._num.style = 'font-size: ' + sc(10) + 'px; font-weight: bold; color: ' + c.fg + ';';
        }
        this.badge.visible = this._g('show-count') !== false;
        this.mailBadge.visible = this.badge.visible;
        this._badgeStyle();
        this._chipStyle();
        this._chipUpdate();
        this._clockRefW();
        let notch = this._g('shape') === 'notch', ear = sc(12);
        for (let e of [this.earL, this.earR]) { e.visible = notch; e.set_size(ear, ear); e.queue_repaint(); }
        this._size(false);
        if (this._open) this._fill(0);
    }

    // A concave corner: the island's colour fills the gap between the notch side and the top edge
    _paintEar(area, right) {
        let cr = area.get_context();
        try {
            let [w, h] = area.get_surface_size();
            let c = (this._c && this._c.bgRgb) || [0, 0, 0];
            cr.setSourceRGBA(c[0] / 255, c[1] / 255, c[2] / 255, 1);
            if (right) {   // fills the top-left corner, curving from the notch's side out along the top edge
                cr.moveTo(0, 0); cr.lineTo(w, 0);
                cr.arcNegative(w, h, w, -Math.PI / 2, Math.PI);
            } else {       // mirror: the top-right corner
                cr.moveTo(w, 0); cr.lineTo(w, h);
                cr.arcNegative(0, h, w, 0, -Math.PI / 2);
            }
            cr.closePath();
            cr.fill();
        } catch (e) {}
        cr.$dispose();
    }

    _badgeStyle() {
        this._badgeStyleFor(this.badge, this.badgeLbl);
        if (this.mailBadge) this._badgeStyleFor(this.mailBadge, this.mailBadgeLbl);
    }

    _badgeStyleFor(badge, lbl) {
        let c = this._c, sc = (n) => this._sc(n), d = sc(18);
        // the bubble is always the same size, whatever the number; long numbers just use slightly smaller text
        let n = (lbl.text || '').length;
        let fs = (Number(this._g('scale')) || 1) * (n >= 3 ? 8.7 : n === 2 ? 10.7 : 11.7);
        let accent = this._g('badge-accent') === true;   // optional: the bubble in the accent colour
        let a = c.accRgb, aLum = (0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2]) / 255;
        let txt = accent ? (aLum > 0.55 ? '#1c1b1f' : '#ffffff') : c.fg;
        let bg = accent ? c.acc : (c.light ? 'rgba(0, 0, 0, 0.10)' : 'rgba(255, 255, 255, 0.16)');
        lbl.style = 'font-size: ' + fs.toFixed(1) + 'px; font-weight: bold; color: ' + txt + '; text-align: center;';
        badge.style = 'width: ' + d + 'px; height: ' + d + 'px; border-radius: ' + (d / 2) + 'px; padding: 0; margin-left: ' + sc(4) +
            'px; background-color: ' + bg + ';';
    }

    // Closed: just wide enough for language | clock | bell, with the clock dead centre
    _closedW() {
        let w = (a) => (a && a.visible) ? a.get_preferred_width(-1)[1] : 0;
        let side = Math.max(w(this._slotActor('left')), w(this._slotActor('right')));
        // Length 0 = as tight as it goes: EN and the bell sit right up against the clock (the clock stays centred,
        // so the wider of the two sides sets the spacing); every step above that adds width evenly to both sides
        let len = Number(this._g('pill-len'));
        let more = this._sc(Math.max(0, Math.min(300, isNaN(len) ? 42 : len)));
        return Math.round(2 * this._sc(8) + 2 * side + Math.max(w(this.timeBtn), this._clkRef && this._clkRef.h24 === this._use24() ? this._clkRef.w : 0) + more);
    }

    // The closed width must not follow the time: "9:59am" is narrower than "10:00am", and most fonts draw
    // "1" narrower than "0", so the pill used to creep wider at 10, 11 and 12 o'clock (and shrink back at 1).
    // Size the clock for the widest time this format can show instead, so the width never changes on its own.
    // Only called from _style() and when the clock format changes, never while Cinnamon is laying things out
    // (it changes the hidden label's text); _closedW() just reads the result.
    _clockRefW() {
        let ref = this.timeRef;
        if (!ref || !this.timeLbl || this._destroyed) return 0;
        let h24 = this._use24();
        let key = h24 + '|' + (this.timeLbl.style || '') + '|' + (this.timeBtn.style || '');
        if (this._clkRef && this._clkRef.key === key) return this._clkRef.w;
        this._clkRef = null;
        // measured with a hidden copy of the clock label (same style), the same way every other width here is measured
        let tries = h24 ? ['00:00', '08:08', '20:58', '23:59'] : ['10:00am', '12:00pm', '10:08pm', '12:58am', '11:59pm'];
        let widest = 0;
        try {
            ref.style = this.timeLbl.style || '';
            for (let t of tries) { ref.text = t; widest = Math.max(widest, ref.get_preferred_width(-1)[1] || 0); }
        } catch (e) { widest = 0; }
        if (!(widest > 0) || widest > this._sc(200)) return 0;   // not measurable yet: fall back to the live width
        let pad = 0;
        try { pad = Math.max(0, this.timeBtn.get_preferred_width(-1)[1] - this.timeLbl.get_preferred_width(-1)[1]); } catch (e) {}
        let w = Math.ceil(widest + pad);
        this._clkRef = { key: key, w: w, h24: h24 };
        return w;
    }

    _closedWFull() { return Math.round(this._closedW()) + (this._g('shape') === 'notch' ? this._sc(8) : 0); }   // a notch reads better a little wider

    // Width of everything beside the island in the outer actor: notch ears, and the chip with its invisible twin
    _extraW() {
        let sc = (n) => this._sc(n);
        return (this._g('shape') === 'notch' ? 2 * sc(12) : 0) + (this.chip && this.chip.visible ? 2 * (this.chip.width + sc(8)) : 0);
    }

    // Place the closed row and the open page by hand, anchored to fixed points on the screen: the clock sits
    // exactly where it sits when closed, and the page where it sits when fully open. Only EN and the bell ride the
    // edges, so nothing wobbles by a pixel while the island grows or shrinks.
    _layoutInside() {
        if (!this.barH || this._destroyed || !this.chipPad || !this.actor || this._inLayout) return;
        // safety valve: if something ever calls this in a tight loop, stop and say so instead of locking up
        let now = GLib.get_monotonic_time();
        if (!this._layWin || now - this._layWin > 1e6) { this._layWin = now; this._layN = 0; }
        if (++this._layN > 400) {
            if (!this._layWarned) { this._layWarned = true; global.logError('M3 Island: layout called too often, backing off'); }
            return;
        }
        this._inLayout = true;
        try { this._layoutInsideNow(); } catch (e) { global.logError('M3 Island: layout: ' + e); }
        this._inLayout = false;
    }

    // At rest the clock and the open page are simply centred in the island. While it grows or shrinks they're
    // held at the screen spot they had when the animation started, so they don't wobble with the changing width.
    _layoutInsideNow() {
        let W = this.root.width;
        if (!(W > 0)) return;
        let sc = (n) => this._sc(n);
        let pw = (a) => a.visible ? a.get_preferred_width(-1)[1] : 0;
        let ph = (a) => a.get_preferred_height(-1)[1];
        let pad = sc(8), H = this.barH;
        // the clock is always just centred in the island (no compensation); the island itself grows evenly
        // around its own centre in whole steps of two pixels, so the centre never moves
        this.clockBox.set_position(0, 0);
        this.clockBox.set_size(W, H);
        let L = this._slotActor('left'), R = this._slotActor('right');
        if (L) L.set_position(pad, Math.round((H - ph(L)) / 2));
        if (R) R.set_position(Math.round(W - pad - pw(R)), Math.round((H - ph(R)) / 2));
        let bx = Math.round((W - this.body.width) / 2);
        if (this.body.x !== bx) this.body.x = bx;
    }

    // ---------- the two spots beside the clock ----------
    // Each side shows one thing: the keyboard language, the bell with its count, the on-screen keyboard,
    // a screenshot (an area, all screens, or one screen), or nothing.
    _slotKinds() {
        let ok = ['lang', 'bell', 'mail', 'osk', 'shot-area', 'shot-all', 'shot-1', 'shot-2', 'shot-3', 'none'];
        let l = String(this._g('slot-left') || 'lang'), r = String(this._g('slot-right') || 'bell');
        if (ok.indexOf(l) < 0) l = 'lang';
        if (ok.indexOf(r) < 0) r = 'bell';
        if (l === r && (l === 'lang' || l === 'bell' || l === 'mail')) l = 'none';   // the language, bell and mail exist only once
        return [l, r];
    }

    _slotActor(side) {
        let k = this._slotKinds()[side === 'left' ? 0 : 1];
        if (k === 'lang') return this.langBtn;
        if (k === 'bell') return this.bellBtn;
        if (k === 'mail') return this.mailBtn;
        if (k === 'none') return null;
        return side === 'left' ? this._slotL : this._slotR;
    }

    _buildSlots() {
        for (let b of [this._slotL, this._slotR]) if (b) { try { b.destroy(); } catch (e) {} }
        this._slotL = this._slotR = null;
        let [l, r] = this._slotKinds();
        let make = (k) => {
            if (k === 'lang' || k === 'bell' || k === 'mail' || k === 'none') return null;
            let icon = k === 'osk' ? 'osk' : k === 'shot-area' ? 'select' : k === 'shot-all' ? 'monitors' : 'monitor';
            let box = new St.BoxLayout();
            let ic = this._drawn(icon, 17);
            box.add_child(ic);
            let num = null;
            if (/^shot-\d$/.test(k)) {
                num = new St.Label({ text: k.slice(5) });
                num.y_align = Clutter.ActorAlign.CENTER;
                box.add_child(num);
            }
            let b = this._btn(box, () => {
                if (k === 'osk') { this._toggleOsk(); return; }
                if (k === 'shot-area') { this._screenshot('area'); return; }
                if (k === 'shot-all') { this._screenshot('all'); return; }
                let m = this._shotMonitors()[parseInt(k.slice(5)) - 1];
                this._screenshot(m || null);   // that screen isn't connected: take the one the island is on
            });
            b._ic = ic; b._num = num;
            this.bar.add_child(b);
            b.connect('notify::width', () => { this._debounce('layin', 15, () => this._layoutInside()); if (this._resizeClosed) this._resizeClosed(); });
            return b;
        };
        this._slotL = make(l);
        this._slotR = make(r);
        this._mailWatch(l === 'mail' || r === 'mail');
    }

    // ---------- mail ----------
    // With the M3 Mint Dock running, its header already knows the unread count (from whichever source you set up
    // there), so the island simply shows that. On its own it finds your mail app and asks it: MailCraft's mailbox,
    // the count the app publishes for launchers, or the "(3)" in its window title. Only runs while mail is shown.
    _mailWatch(on) {
        if (!on) {
            if (this._mailTimer) { GLib.source_remove(this._mailTimer); this._mailTimer = 0; }
            if (this._mailSub) { try { Gio.DBus.session.signal_unsubscribe(this._mailSub); } catch (e) {} this._mailSub = 0; }
            return;
        }
        if (this._mailTimer) return;
        this._mailLauncher = this._mailLauncher || {};
        try {
            this._mailSub = Gio.DBus.session.signal_subscribe(null, 'com.canonical.Unity.LauncherEntry', 'Update', null, null,
                Gio.DBusSignalFlags.NONE, (c, sender, path, iface, sig, params) => {
                    try {
                        let [uri, props] = params.deep_unpack();
                        let id = String(uri).replace(/^application:\/\//, '').replace(/\.desktop$/, '');
                        let count = props.count ? props.count.deep_unpack() : null;
                        let vis = props['count-visible'] ? props['count-visible'].deep_unpack() : true;
                        this._mailLauncher[id] = vis && count !== null ? Number(count) : 0;
                        this._mailRefresh();
                    } catch (e) {}
                });
        } catch (e) {}
        this._mailTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 4000, () => {
            if (this._destroyed) { this._mailTimer = 0; return GLib.SOURCE_REMOVE; }
            try { this._mailRefresh(); } catch (e) {}
            return GLib.SOURCE_CONTINUE;
        });
        this._mailRefresh();
    }

    _mailApp() {
        if (this._mailAppInfo !== undefined && Date.now() - (this._mailAppAt || 0) < 60000) return this._mailAppInfo;
        this._mailAppAt = Date.now();
        let app = null;
        try { app = Gio.AppInfo.get_all().find(a => /mailcraft/i.test((a.get_name() || '') + ' ' + (a.get_id() || ''))) || null; } catch (e) {}
        if (!app) try { app = Gio.AppInfo.get_default_for_type('x-scheme-handler/mailto', false); } catch (e) {}
        this._mailAppInfo = app;
        return app;
    }

    _mailRefresh() {
        if (this._destroyed || !this.mailBtn || !this.mailBtn.visible) return;
        let d = this._dock();
        if (d && d._tray && d._tray.counts && typeof d._tray.counts.mail === 'number') { this._mailSet(d._tray.counts.mail); return; }
        let app = this._mailApp();
        let id = app ? (app.get_id() || '').replace(/\.desktop$/, '') : '';
        if (app && /mailcraft/i.test(id + ' ' + (app.get_name() || '')) && this._mailcraftCount()) return;
        if (id && id in (this._mailLauncher || {})) { this._mailSet(this._mailLauncher[id]); return; }
        let n = 0;
        if (id) {
            try {
                let tr = imports.gi.Cinnamon.WindowTracker.get_default();
                for (let wa of global.get_window_actors()) {
                    let w = wa.meta_window, a = tr.get_window_app(w);
                    if (!a || (a.get_id() || '').replace(/\.desktop$/, '') !== id) continue;
                    let m = (w.get_title() || '').match(/\((\d+)\)|\b(\d+)\s+(?:unread|new)\b/i);
                    if (m) n = Math.max(n, parseInt(m[1] || m[2], 10));
                }
            } catch (e) {}
        }
        this._mailSet(n);
    }

    // MailCraft keeps a local mailbox; mailcraft-cli reads its unread count (only when the file has changed)
    _mailcraftCount() {
        let cli = GLib.find_program_in_path('mailcraft-cli');
        if (!cli) for (let dir of ['.local/bin', 'bin']) {
            let c = GLib.build_filenamev([GLib.get_home_dir(), dir, 'mailcraft-cli']);
            if (GLib.file_test(c, GLib.FileTest.IS_EXECUTABLE)) { cli = c; break; }
        }
        let box = GLib.build_filenamev([GLib.get_user_config_dir(), 'mailcraft', 'mailbox.mailcraft']);
        if (!cli || !GLib.file_test(box, GLib.FileTest.EXISTS)) return false;
        let mtime = 0;
        try { mtime = Gio.File.new_for_path(box).query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null).get_attribute_uint64('time::modified'); } catch (e) {}
        let mc = this._mc || (this._mc = { mtime: -1, value: null, busy: false });
        if (mc.value !== null) this._mailSet(mc.value);
        if (mc.busy || mc.mtime === mtime) return true;
        mc.busy = true;
        this._run([cli, 'folders', box], (ok, out) => {
            mc.busy = false;
            if (this._destroyed) return;
            try {
                let j = JSON.parse(out), n = 0;
                let walk = (list) => (list || []).forEach(f => { if (f.kind === 'inbox') n += Number(f.unread) || 0; walk(f.folders); });
                (j.accounts || []).forEach(a => walk(a.folders));
                mc.value = n; mc.mtime = mtime;
                this._mailSet(n);
            } catch (e) { mc.mtime = mtime; }
        });
        return true;
    }

    _mailSet(n) {
        n = Math.max(0, Number(n) || 0);
        let txt = n > 99 ? '99+' : String(n);
        if (this.mailBadgeLbl.text === txt) return;
        this.mailBadgeLbl.text = txt;
        this._badgeStyle();
        let b = this.mailBadge;
        if (typeof b.ease === 'function') {   // the number rolls up into place, like the bell's
            b.remove_all_transitions();
            b.scale_x = 1; b.scale_y = 1;
            b.translation_y = this._sc(8);
            b.opacity = 0;
            b.ease({ translation_y: 0, opacity: 255, duration: 260, mode: Clutter.AnimationMode.EASE_OUT_CUBIC });
        }
    }

    _openMail() {
        let d = this._dock();
        if (d && typeof d._openMail === 'function') { try { d._openMail(); return; } catch (e) {} }
        let app = this._mailApp();
        if (!app) { Main.notify('M3 Island', 'No email app found. Set one as your default mail app.'); return; }
        try { app.launch([], global.create_app_launch_context(0, -1)); } catch (e) { global.logError('M3 Island: open mail: ' + e); }
    }

    _openW() { return this._sc(Math.max(360, Math.min(640, Number(this._g('open-size')) || 410))); }

    _shapeStyle() {
        this.root.style = '';
        if (this.bgArea) this.bgArea.queue_repaint();
    }

    // Rounded island + soft shadow. Corner radius = min(26, half the current height), so a closed pill is fully
    // round and the open card has gentle corners, with every size in between drawn correctly.
    _paintBg(area) {
        let cr = area.get_context();
        try {
            let [W, H] = area.get_surface_size();
            let m = this._sc(BG_PAD), w = W - 2 * m, h = H - 2 * m;
            if (w > 1 && h > 1) {
                let c = (this._c && this._c.bgRgb) || [0, 0, 0];
                let notch = this._g('shape') === 'notch';
                let r = Math.min(this._sc(26), h / 2, w / 2);
                let shape = (x, y, ww, hh, rr) => {
                    cr.newSubPath();
                    if (notch) { cr.moveTo(x, y); cr.lineTo(x + ww, y); }
                    else { cr.arc(x + ww - rr, y + rr, rr, -Math.PI / 2, 0); }
                    cr.arc(x + ww - rr, y + hh - rr, rr, 0, Math.PI / 2);
                    cr.arc(x + rr, y + hh - rr, rr, Math.PI / 2, Math.PI);
                    if (notch) cr.lineTo(x, y);
                    else cr.arc(x + rr, y + rr, rr, Math.PI, Math.PI * 1.5);
                    cr.closePath();
                };
                if (!notch) {   // minimal Material 3 elevation: a tight, faint shadow just below the edge
                    let k = (Number(this._g('scale')) || 1);
                    for (let [g, dy, a] of [[2.5, 2, 0.05], [1.5, 1.5, 0.07], [0.6, 1, 0.10]]) {
                        cr.setSourceRGBA(0, 0, 0, a);
                        shape(m - g * k, m - g * k + dy * k, w + 2 * g * k, h + 2 * g * k, r + g * k);
                        cr.fill();
                    }
                }
                cr.setSourceRGBA(c[0] / 255, c[1] / 255, c[2] / 255, 1);
                shape(m, m, w, h, r);
                cr.fill();
            }
        } catch (e) {}
        cr.$dispose();
    }

    // Grow / shrink. The island's size and its x position ease together with the same curve, so it stays
    // put around its anchor instead of being re-centred a frame late.
    // Grow / shrink, driven frame by frame from one progress value: the island's size and its position are
    // both computed from the same rounded width on every frame, so the centre can't drift or wobble
    _size(anim) {
        if (!this.barH) return;
        let sc = (n) => this._sc(n);
        let open = this._open;
        let even = (n) => 2 * Math.round(n / 2);
        let w = even(open ? this._openW() : this._closedWFull());
        let h = Math.round(open ? this.barH + sc(184) : this.barH);
        let extra = () => this._extraW();
        this._shapeStyle();
        if (this._tl) { let t = this._tl; this._tl = null; try { t.stop(); } catch (e) {} }
        let finish = () => {
            this._animating = false;   // (position is already exact: apply() placed it from the final width)
            this._layoutInside();      // back to plain centring now it's at rest
            if (this._open || this._destroyed) return;
            this.body.visible = false;
            this.holder.destroy_all_children();
            this.dots.destroy_all_children();
            this._dotSig = null;
        };
        let y = Math.round(this._topY());
        let apply = (cw, ch) => {
            this.root.set_size(cw, ch);
            this.actor.set_position(this._targetX(cw + extra()), y);
            this._layoutInside();
        };
        let w0 = even(this.root.width), h0 = Math.round(this.root.height);
        if (!anim || w0 <= 0) { this._animating = false; apply(w, h); if (!open) finish(); return; }
        let tl = null;
        try { tl = new Clutter.Timeline({ duration: open ? 380 : 270, actor: this.root }); }
        catch (e) { try { tl = new Clutter.Timeline({ duration: open ? 380 : 270 }); } catch (e2) { tl = null; } }
        if (!tl) { apply(w, h); finish(); return; }
        // a smooth "decelerate" curve, computed here so it's the same on every Cinnamon version
        let curve = open ? (p) => 1 - Math.pow(1 - p, 4) : (p) => 1 - Math.pow(1 - p, 3);
        this._animating = true;
        this._tl = tl;
        let step = () => {
            if (this._tl !== tl || this._destroyed) return;
            let p = curve(Math.max(0, Math.min(1, tl.get_elapsed_time() / tl.get_duration())));
            apply(even(w0 + (w - w0) * p), Math.round(h0 + (h - h0) * p));
        };
        tl.connect('new-frame', step);
        let done = () => {
            if (this._tl !== tl) return;
            this._tl = null;
            this._cancelDeb('animguard');
            apply(w, h);
            finish();
        };
        tl.connect('completed', done);
        tl.start();
        // safety net: if the frame clock ever stalls, still land on the final size instead of staying "animating"
        this._debounce('animguard', tl.get_duration() + 400, () => { if (this._tl === tl) { try { tl.stop(); } catch (e) {} done(); } });
    }

    _topY() {
        let m = Main.layoutManager.primaryMonitor;
        return m ? m.y + (this._g('shape') === 'notch' ? 0 : this._sc(Math.max(0, Math.min(40, Number(this._g('top-gap')) || 0)))) : 0;
    }

    // Left edge for a given total width (linear in the width, so easing both together keeps it steady)
    _targetX(w) {
        let m = Main.layoutManager.primaryMonitor;
        if (!m) return 0;
        let margin = this._sc(10);
        let lo = m.x + margin, hi = m.x + m.width - margin - w;
        let t = Math.max(0, Math.min(100, Number(this._g('position')))) / 100;
        if (isNaN(t)) t = 0.5;
        return Math.round(lo + Math.max(0, hi - lo) * t);
    }

    _place() {
        if (this._destroyed || this._animating || !Main.layoutManager.primaryMonitor) return;
        let w = this.actor.width > 0 ? this.actor.width : this.actor.get_preferred_width(-1)[1];
        let x = this._targetX(w), y = Math.round(this._topY());
        if (this.actor.x !== x || this.actor.y !== y) this.actor.set_position(x, y);
        this._debounce('layin', 15, () => this._layoutInside());
    }

    // ---------- open / close ----------
    _hover() {
        if (this.root.hover) {
            this._cancelDeb('close');
            if (!this._open) this._debounce('open', Math.max(0, Number(this._g('open-delay')) || 0) || 1, () => this._openIt());
        } else {
            this._cancelDeb('open');
            let later = () => this._debounce('close', 500, () => {
                if (this.root.hover || this._pointerInside() || this._calModalOn || this._dragging) { later(); return; }   // stays while typing an event
                this._closeIt(false);
            });
            later();
        }
    }

    // Belt and braces for "is the mouse still over it" (hover can blink while the island resizes)
    _pointerInside() {
        try {
            let [px, py] = global.get_pointer();
            let [ax, ay] = this.actor.get_transformed_position();
            return px >= ax && px < ax + this.actor.width && py >= ay - 2 && py < ay + this.root.height + 2;
        } catch (e) { return false; }
    }

    _show(key) {
        if (this._pages().indexOf(key) < 0) return;
        let p = this._pages();
        let dir = p.indexOf(key) >= p.indexOf(this._key) ? 1 : -1;
        let same = key === this._key;
        this._key = key;
        if (!this._open) this._openIt();
        else if (!same) this._fill(dir);
    }

    _openIt() {
        if (this._open || this._hidden || this._destroyed) return;
        if (!this._pages().length) return;
        this._open = true;
        this._cancelDeb('close');
        if (this._mp) this._mprisScan();
        if (this._pages().indexOf(this._key) < 0) this._key = this._pages()[0];
        if (this._pages().indexOf('sensors') >= 0) {   // bring mic / camera / VPN up to date (skipped while closed)
            if (this._micDirty || this._micPoll) { this._micDirty = false; this._micCheck(); }
            this._privPoll();
        }
        this.body.visible = true;
        this.body.remove_all_transitions();
        this.body.opacity = 0;
        this._fill(0);
        this._size(true);
        this.body.ease({ opacity: 255, delay: 110, duration: 200, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
    }

    _closeIt(now) {
        if (!this._open) return;
        this._open = false;
        this._calModal(false);
        this._calView = 'day';
        this._calSel = null;   // next time, the calendar starts on today again
        this._live = {};
        this.body.remove_all_transitions();
        if (now) {
            this.body.opacity = 0; this.body.visible = false;
            this.holder.destroy_all_children(); this.dots.destroy_all_children();
            this._dotSig = null;
            this._size(false);
            return;
        }
        this.body.ease({ opacity: 0, duration: 110, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
        this._size(true);
    }

    _scroll(ev) {
        let d = ev.get_scroll_direction(), step = 0, SD = Clutter.ScrollDirection;
        if (d === SD.UP || d === SD.LEFT) step = -1;
        else if (d === SD.DOWN || d === SD.RIGHT) step = 1;
        else if (d === SD.SMOOTH) {
            let [dx, dy] = ev.get_scroll_delta();
            this._acc = (this._acc || 0) + (Math.abs(dy) >= Math.abs(dx) ? dy : dx);
            if (Math.abs(this._acc) >= 1) { step = this._acc > 0 ? 1 : -1; this._acc = 0; }
        }
        if (!step) return Clutter.EVENT_STOP;
        if (!this._open) { this._openIt(); return Clutter.EVENT_STOP; }
        let now = GLib.get_monotonic_time() / 1000;
        if (now - (this._flipAt || 0) < 200) return Clutter.EVENT_STOP;
        this._flipAt = now;
        let p = this._pages();
        if (!p.length) return Clutter.EVENT_STOP;
        this._key = p[(Math.max(0, p.indexOf(this._key)) + step + p.length) % p.length];
        this._fill(step);
        return Clutter.EVENT_STOP;
    }

    _pages() {
        let p = [];
        let on = (k) => this._g('page-' + k) !== false;
        if (on('music')) p.push('music');
        if (on('weather')) p.push('weather');
        if (on('sensors')) p.push('sensors');
        if (on('clock')) p.push('clock');
        if (on('timer') && this._gemLeft() > 0) p.push('timer');
        for (let k of ['calendar', 'system', 'clip', 'notif']) if (on(k)) p.push(k);
        return p;
    }

    _refresh(key) {
        if (!this._open) return;
        if (this._dragging && this._key === 'notif') { this._debounce('fillafter', 400, () => this._refresh(key)); return; }
        if (this._calView === 'add' && this._key === 'calendar') return;   // don't wipe a half-typed event
        if (key && key !== this._key && key !== 'pages') return;
        this._debounce('fill', 60, () => { if (this._open) this._fill(0); });
    }

    _fill(dir) {
        if (!this._open) return;
        let sc = (n) => this._sc(n), c = this._c;
        let pages = this._pages();
        if (!pages.length) { this._closeIt(true); return; }
        if (pages.indexOf(this._key) < 0) this._key = pages[0];
        if (this._key !== 'calendar' && (this._calModalOn || this._calView === 'add')) { this._calView = 'day'; this._calModal(false); }
        let old = this.holder.get_children();
        this._live = {};
        let page;
        try {
            page = { weather: () => this._pWeather(), clock: () => this._pClock(), music: () => this._pMusic(), sensors: () => this._pSensors(), timer: () => this._pTimer(), calendar: () => this._pCalendar(),
                     system: () => this._pSystem(), clip: () => this._pClip(), notif: () => this._pNotifs() }[this._key]();
        } catch (e) {
            global.logError('M3 Island: page ' + this._key + ': ' + e);
            page = this._lbl('Something went wrong here', 12, c.faint);
        }
        page.x_expand = true; page.y_expand = true;
        page.reactive = true;   // keeps the wheel and hover working over the empty parts of a page
        this.holder.add_child(page);
        let AM = Clutter.AnimationMode;
        if (dir && typeof page.ease === 'function') {
            // the old page drifts out one way while the new one glides in from the other
            for (let o of old) {
                o.remove_all_transitions();
                o.reactive = false;
                o.ease({ translation_x: o.translation_x - dir * sc(70), opacity: 0, duration: 240, mode: AM.EASE_OUT_QUAD,
                         onComplete: () => { try { o.destroy(); } catch (e) {} } });
            }
            page.translation_x = dir * sc(70);
            page.opacity = 0;
            page.ease({ translation_x: 0, opacity: 255, duration: 320, mode: AM.EASE_OUT_CUBIC });
        } else {
            for (let o of old) o.destroy();
        }
        // dots: rebuilt only when the set of pages changes; otherwise the current one glides wider
        let sig = pages.join(',') + '|' + sc(6);
        if (this._dotSig !== sig || this.dots.get_n_children() !== pages.length) {
            this._dotSig = sig;
            this.dots.destroy_all_children();
            for (let k of pages) {
                let d = new St.Widget({ reactive: true });
                d._key = k;
                d.height = sc(6);
                d.width = sc(k === this._key ? 16 : 6);
                d.connect('button-press-event', () => { this._show(k); return Clutter.EVENT_STOP; });
                this.dots.add_child(d);
            }
        }
        for (let d of this.dots.get_children()) {
            let on = d._key === this._key;
            d.style = 'border-radius: ' + sc(3) + 'px; background-color: ' + (on ? c.acc : c.dots) + '; transition-duration: 240ms;';
            d.remove_all_transitions();
            if (typeof d.ease === 'function' && d.width > 0) d.ease({ width: sc(on ? 16 : 6), duration: 260, mode: AM.EASE_OUT_CUBIC });
            else d.width = sc(on ? 16 : 6);
        }
        this._tickPage(true);
    }

    // ---------- small builders ----------
    _lbl(text, size, color, bold, extra) {
        let l = new St.Label({ text: text || '' });
        l.style = 'font-size: ' + this._sc(size || 12) + 'px; color: ' + (color || this._c.fg) + ';' + (bold ? ' font-weight: bold;' : '') + (extra ? ' ' + extra : '');
        l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        l.y_align = Clutter.ActorAlign.CENTER;
        return l;
    }

    _icon(name, size) {
        let ic = new St.Icon({ icon_name: name, icon_size: this._sc(size || 18) });
        ic.style = 'color: ' + this._c.fg + ';';
        ic.y_align = Clutter.ActorAlign.CENTER;
        return ic;
    }

    _drawn(name, w, h) {
        let a = new St.DrawingArea();
        a.set_size(this._sc(w), this._sc(h || w));
        a.x_align = Clutter.ActorAlign.CENTER; a.y_align = Clutter.ActorAlign.CENTER;
        a.connect('repaint', (x) => this._paint(x, name));
        return a;
    }

    _row(spacing) {
        let r = new St.BoxLayout();
        r.style = 'spacing: ' + this._sc(spacing === undefined ? 8 : spacing) + 'px;';
        return r;
    }

    _col(spacing) {
        let r = new St.BoxLayout({ vertical: true });
        r.style = 'spacing: ' + this._sc(spacing === undefined ? 4 : spacing) + 'px;';
        return r;
    }

    _card(child, onClick, radius, pad) {
        let sc = (n) => this._sc(n);
        let b = new St.BoxLayout({ vertical: true, style_class: 'm3isl-card', reactive: !!onClick, track_hover: !!onClick });
        b.style = 'border-radius: ' + sc(radius || 14) + 'px; padding: ' + (pad || (sc(6) + 'px ' + sc(12) + 'px')) + ';';
        if (child) b.add_child(child);
        if (onClick) b.connect('button-press-event', (a, ev) => {
            if (ev.get_button() !== 1) return Clutter.EVENT_PROPAGATE;
            this._squish(b);
            onClick(b);
            return Clutter.EVENT_STOP;
        });
        return b;
    }

    _bar(frac, col) {
        let sc = (n) => this._sc(n), c = this._c;
        let track = new St.Widget({ reactive: true });
        track.x_expand = true;
        track.style = 'height: ' + sc(4) + 'px; border-radius: ' + sc(2) + 'px; background-color: ' + (c.light ? 'rgba(0, 0, 0, 0.12)' : 'rgba(255, 255, 255, 0.18)') + ';';
        let fill = new St.Widget();
        let paint = (cc) => { fill.style = 'height: ' + sc(4) + 'px; border-radius: ' + sc(2) + 'px; background-color: ' + (cc || c.acc) + ';'; };
        paint(col);
        track.add_child(fill);
        let bar = { track: track, frac: Math.max(0, Math.min(1, frac || 0)) };
        bar.set = (f, cc) => {
            bar.frac = Math.max(0, Math.min(1, Number(f) || 0));
            if (cc) paint(cc);
            fill.width = Math.round(track.width * bar.frac);
        };
        track.connect('notify::width', () => bar.set(bar.frac));
        return bar;
    }

    _spacer() { let s = new St.Widget(); s.x_expand = true; return s; }

    _fmt(sec) {
        sec = Math.max(0, Math.floor(sec));
        let h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
        let two = (n) => (n < 10 ? '0' : '') + n;
        return h ? h + ':' + two(m) + ':' + two(s) : m + ':' + two(s);
    }

    // ---------- pages ----------
    _pMusic() {
        let sc = (n) => this._sc(n), c = this._c;
        let info = this._mprisInfo();
        this._live.musicPage = true;
        let page = this._col(10);
        page.y_align = Clutter.ActorAlign.CENTER;   // sits in the middle of the island, like the calendar and weather
        let top = this._row(12);
        let art = new St.Widget({ layout_manager: new Clutter.BinLayout() });
        let artBase = 'width: ' + sc(70) + 'px; height: ' + sc(70) + 'px; border-radius: ' + sc(16) + 'px; ';
        art.style = artBase + 'background-color: rgba(127, 127, 127, 0.22);';
        let note = this._icon('audio-x-generic-symbolic', 30);
        note.x_expand = true; note.y_expand = true;
        note.x_align = Clutter.ActorAlign.CENTER;
        art.add_child(note);
        top.add_child(art);
        let col = this._col(2);
        col.x_expand = true;
        col.y_align = Clutter.ActorAlign.CENTER;
        top.add_child(col);
        page.add_child(top);
        if (!info) {
            col.add_child(this._lbl('Nothing playing', 15, c.fg, true));
            col.add_child(this._lbl('Play something in any music or video app', 12, c.dim));
            return page;
        }
        col.add_child(this._lbl(info.title || 'Unknown title', 15, c.fg, true));
        col.add_child(this._lbl(info.artist || ' ', 12, c.dim));
        col.add_child(this._lbl(info.app, 11, c.faint));
        let ctl = this._row(2);
        ctl.y_align = Clutter.ActorAlign.CENTER;
        let playing = info.status === 'Playing';
        ctl.add_child(this._btn(this._icon('media-skip-backward-symbolic', 18), () => this._mprisCall('Previous'), 6));
        ctl.add_child(this._btn(this._icon(playing ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic', 26), () => this._mprisCall('PlayPause'), 7));
        ctl.add_child(this._btn(this._icon('media-skip-forward-symbolic', 18), () => this._mprisCall('Next'), 6));
        top.add_child(ctl);
        let L = this._live.music = { len: info.len, url: info.art, title: info.title };
        if (info.len > 0) {
            let prog = this._row(10);
            L.pos = this._lbl('', 11, c.faint);
            L.bar = this._squiggle(info.status === 'Playing');
            // pick up where it was last seen (same song), so the bar opens in the right place instead of jumping
            let lp = this._mpLast;
            if (lp && lp.title === info.title && lp.len === info.len) {
                let us = lp.us + (info.status === 'Playing' ? (GLib.get_monotonic_time() - lp.t) : 0);
                L.bar.sync(Math.min(us, info.len), info.len);
                L.pos.text = this._fmt(Math.min(us, info.len) / 1e6);
            }
            L.bar.track.y_align = Clutter.ActorAlign.CENTER;
            L.bar.track.connect('button-press-event', (a, ev) => {   // click the bar to jump there
                let [x] = ev.get_coords();
                let [tx] = L.bar.track.get_transformed_position();
                if (L.bar.track.width > 0) this._mprisSeek((x - tx) / L.bar.track.width);
                return Clutter.EVENT_STOP;
            });
            prog.add_child(L.pos);
            prog.add_child(L.bar.track);
            prog.add_child(this._lbl(this._fmt(info.len / 1e6), 11, c.faint));
            page.add_child(prog);
        }
        this._mprisArt(info.art, (path) => {
            if (!this._live || this._live.music !== L || !path || /["\\]/.test(path)) return;
            art.style = artBase + 'background-image: url("' + path + '"); background-size: cover;';
            note.visible = false;
        });
        return page;
    }

    _pSensors() {
        let sc = (n) => this._sc(n), c = this._c, P = this._priv;
        let page = this._row(10);
        let tile = (kind, name, status, onClick) => {
            let b = this._card(null, onClick, 20, sc(10) + 'px ' + sc(6) + 'px');
            b.x_expand = true;
            b.style += ' spacing: ' + sc(5) + 'px;';
            b.add_child(this._drawn('priv-' + kind, kind === 'vpn' ? 44 : 32, 32));
            let n = this._lbl(name, 13, c.fg, true); n.x_align = Clutter.ActorAlign.CENTER;
            let s = this._lbl(status, 11, c.faint); s.x_align = Clutter.ActorAlign.CENTER;
            b.add_child(n); b.add_child(s);
            return b;
        };
        let apps = (l) => l && l.length ? ' · ' + l.slice(0, 2).join(', ') : '';
        page.add_child(tile('mic', 'Microphone', P.muted ? 'Muted · tap to unmute' : P.mic ? 'In use' + apps(P.micApps) : 'Not in use · tap to mute', () => this._micToggle()));
        page.add_child(tile('cam', 'Camera', P.cam ? 'In use' + apps(P.camApps) : (this._hasCam === false ? 'No camera found' : 'Not in use'), null));
        page.add_child(tile('vpn', 'VPN', P.vpn ? 'Connected' : 'Not connected', () => {
            try { Gio.Subprocess.new(['cinnamon-settings', 'network'], Gio.SubprocessFlags.NONE); } catch (e) {}
        }));
        return page;
    }

    _pTimer() {
        let c = this._c, t = this._gem && this._gem.tmr;
        let page = this._col(2);
        page.y_align = Clutter.ActorAlign.CENTER;
        let head = this._row(6);
        head.x_align = Clutter.ActorAlign.CENTER;
        head.add_child(this._icon(t && t.paused ? 'media-playback-pause-symbolic' : 'alarm-symbolic', 14));
        head.add_child(this._lbl((t && t.label) || 'Timer', 12, c.dim));
        page.add_child(head);
        let big = this._lbl(this._fmt(Math.ceil(this._gemLeft() / 1000)), 46, c.fg, true);
        big.x_align = Clutter.ActorAlign.CENTER;
        page.add_child(big);
        let foot = this._lbl(t && t.paused ? 'Paused' : 'Set by Gemini', 11, t && t.paused ? c.faint : c.acc);
        foot.x_align = Clutter.ActorAlign.CENTER;
        page.add_child(foot);
        this._live.timer = { big: big };
        return page;
    }

    // ---------- calendar: browse days and months, see what's on, add an event to your Mint calendar ----------
    _pCalendar() {
        if (this._calView === 'add') return this._pCalAdd();
        let sc = (n) => this._sc(n), c = this._c;
        let now = new Date();
        let sel = this._calSel || new Date(now.getFullYear(), now.getMonth(), now.getDate());
        this._calSel = sel;
        this._calEnsure(sel);
        let isToday = sel.getFullYear() === now.getFullYear() && sel.getMonth() === now.getMonth() && sel.getDate() === now.getDate();
        let move = (dd, dm) => {
            let d = new Date(sel.getFullYear(), sel.getMonth() + dm, 1);
            let last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
            this._calSel = new Date(d.getFullYear(), d.getMonth(), Math.min(sel.getDate(), last) + dd);
            this._fill(0);
        };
        let arrow = (name, fn) => this._btn(this._icon(name, 14), fn, 3);
        let page = this._row(14);
        // left: the date, with day and month arrows; tap the big number to jump back to today
        let day = this._col(0);
        day.y_align = Clutter.ActorAlign.CENTER;
        day.style += ' min-width: ' + sc(120) + 'px;';
        let fmt = (f) => GLib.DateTime.new_local(sel.getFullYear(), sel.getMonth() + 1, sel.getDate(), 12, 0, 0).format(f);
        let wd = this._lbl(isToday ? 'Today' : fmt('%A'), 13, c.acc, true);
        wd.x_align = Clutter.ActorAlign.CENTER;
        day.add_child(wd);
        let dr = this._row(2);
        dr.x_align = Clutter.ActorAlign.CENTER;
        dr.add_child(arrow('go-previous-symbolic', () => move(-1, 0)));
        let big = this._btn(this._lbl(fmt('%-d'), 40, c.fg, true), () => { this._calSel = null; this._fill(0); }, 0);
        big.style = 'padding: 0 ' + sc(6) + 'px;';
        dr.add_child(big);
        dr.add_child(arrow('go-next-symbolic', () => move(1, 0)));
        day.add_child(dr);
        let mr = this._row(2);
        mr.x_align = Clutter.ActorAlign.CENTER;
        mr.add_child(arrow('pan-start-symbolic', () => move(0, -1)));
        mr.add_child(this._lbl(fmt('%b %Y'), 11, c.dim, true));
        mr.add_child(arrow('pan-end-symbolic', () => move(0, 1)));
        day.add_child(mr);
        page.add_child(day);
        // right: what's on that day, and a button to add something
        let list = this._col(5);
        list.x_expand = true;
        list.y_align = Clutter.ActorAlign.CENTER;
        let evs = this._eventsOn(sel);
        if (isToday) evs = evs.filter(e => e.allDay || e.e.getTime() > now.getTime());
        let head = this._row(6);
        let hl = this._lbl(this._calSaving ? 'Saving \u201c' + this._calSaving + '\u201d\u2026' : this._cal.error ? 'Calendar service not available' : evs.length ? (isToday ? 'Still to come' : 'Events') : (isToday ? 'Nothing else today' : 'No events'), 11, c.faint);
        hl.x_expand = true;
        head.add_child(hl);
        let add = this._btn(this._lbl('+ Add event', 11, c.light ? '#ffffff' : '#1c1b1f', true), () => this._calStartAdd(sel));
        add.style = 'padding: ' + sc(3) + 'px ' + sc(10) + 'px; background-color: ' + c.acc + ';';
        head.add_child(add);
        list.add_child(head);
        let tf = this._use24() ? '%H:%M' : '%-I:%M %p';
        for (let ev of evs.slice(0, 3)) {
            let r = this._row(8);
            let dot = new St.Widget();
            dot.y_align = Clutter.ActorAlign.CENTER;
            dot.style = 'width: ' + sc(8) + 'px; height: ' + sc(8) + 'px; border-radius: ' + sc(4) + 'px; background-color: ' + (ev.color || c.acc) + ';';
            r.add_child(dot);
            let when = ev.allDay ? 'All day' : GLib.DateTime.new_from_unix_local(Math.floor(ev.s.getTime() / 1000)).format(tf);
            r.add_child(this._lbl(when, 11, c.faint, false, 'min-width: ' + sc(58) + 'px;'));
            let st = this._lbl(ev.summary || '(No title)', 13, c.fg, true);
            st.x_expand = true;
            r.add_child(st);
            list.add_child(r);
        }
        if (evs.length > 3) list.add_child(this._lbl('+' + (evs.length - 3) + ' more', 11, c.faint));
        let app = this._btn(this._lbl('Open calendar app  ›', 10, c.faint), () => this._openCalendarApp(), 2);
        app.x_align = Clutter.ActorAlign.START;
        list.add_child(app);
        page.add_child(list);
        return page;
    }

    _calStartAdd(day) {
        let n = new Date();
        let same = day.getFullYear() === n.getFullYear() && day.getMonth() === n.getMonth() && day.getDate() === n.getDate();
        let h = Math.min(same ? n.getHours() + 1 : 9, 22);
        let hm = (hh) => this._alText(hh, 0);
        this._calForm = { day: day, title: '', allDay: false, start: hm(h), end: hm(h + 1), err: '' };
        this._calView = 'add';
        this._fill(0);
    }

    // Typing needs the keyboard, so the island holds it (and stays open) while the form is up
    _calModal(on) {
        if (on && !this._calModalOn) {
            try { if (Main.pushModal(this.actor) === false) return; this._calModalOn = true; } catch (e) { global.logError('M3 Island: keyboard focus: ' + e); return; }
            // a click anywhere outside the island cancels the form (so the grab can never trap you)
            this._calOutsideId = global.stage.connect('captured-event', (st, ev) => {
                if (ev.type() !== Clutter.EventType.BUTTON_PRESS) return Clutter.EVENT_PROPAGATE;
                let [x, y] = ev.get_coords();
                let [ax, ay] = this.root.get_transformed_position();
                if (x >= ax && x < ax + this.root.width && y >= ay && y < ay + this.root.height) return Clutter.EVENT_PROPAGATE;
                this._calEndAdd();
                return Clutter.EVENT_STOP;
            });
        } else if (!on && this._calModalOn) {
            if (this._calOutsideId) { try { global.stage.disconnect(this._calOutsideId); } catch (e) {} this._calOutsideId = 0; }
            try { Main.popModal(this.actor); } catch (e) {}
            this._calModalOn = false;
        }
    }

    _calEndAdd() {
        this._calView = 'day';
        this._calModal(false);
        if (this._open) this._fill(0);
    }

    _calParseTime(str) {
        let m = String(str || '').trim().toLowerCase().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a|p)?$/);
        if (!m) return null;
        let h = parseInt(m[1]), mi = m[2] ? parseInt(m[2]) : 0;
        if (mi > 59) return null;
        if (m[3]) {
            if (h < 1 || h > 12) return null;
            h = h % 12 + (m[3][0] === 'p' ? 12 : 0);
        } else if (h > 23) return null;
        return String(h).padStart(2, '0') + ':' + String(mi).padStart(2, '0');
    }

    _pCalAdd() {
        let sc = (n) => this._sc(n), c = this._c, f = this._calForm;
        let page = this._col(6);
        page.y_align = Clutter.ActorAlign.CENTER;
        let nice = GLib.DateTime.new_local(f.day.getFullYear(), f.day.getMonth() + 1, f.day.getDate(), 12, 0, 0).format('%A, %B %-d');
        page.add_child(this._lbl('New event · ' + nice, 11, c.acc, true));
        let entry = (hint, text) => {
            let e = new St.Entry({ hint_text: hint, text: text || '', can_focus: true });
            e.style = 'font-size: ' + sc(13) + 'px; color: ' + c.fg + '; caret-color: ' + c.fg + '; selected-color: ' + (c.light ? '#ffffff' : '#1c1b1f') +
                '; selection-background-color: ' + c.acc + '; background-color: rgba(127, 127, 127, 0.16); border-radius: ' + sc(12) +
                'px; padding: ' + sc(5) + 'px ' + sc(12) + 'px; border: none;';
            e.x_expand = true;
            return e;
        };
        let title = entry('Title', f.title);
        page.add_child(title);
        let row = this._row(6);
        let tog = (txt, on, fn) => {
            let b = this._btn(this._lbl(txt, 11, on ? (c.light ? '#ffffff' : '#1c1b1f') : c.fg, true), fn);
            b.style = 'padding: ' + sc(4) + 'px ' + sc(10) + 'px; background-color: ' + (on ? c.acc : 'rgba(127, 127, 127, 0.16)') + ';';
            return b;
        };
        let start = null, end = null;
        let grab = () => { f.title = title.get_text(); if (start) { f.start = start.get_text(); f.end = end.get_text(); } };
        row.add_child(tog('Timed', !f.allDay, () => { grab(); f.allDay = false; this._fill(0); }));
        row.add_child(tog('All day', f.allDay, () => { grab(); f.allDay = true; this._fill(0); }));
        if (!f.allDay) {
            start = entry('Start', f.start);
            end = entry('End', f.end);
            row.add_child(start);
            row.add_child(this._lbl('–', 12, c.faint));
            row.add_child(end);
        }
        page.add_child(row);
        let btns = this._row(6);
        let msg = this._lbl(f.err || 'Saves to your Mint calendar', 11, f.err ? '#ff6b6b' : c.faint);
        msg.x_expand = true;
        btns.add_child(msg);
        let cancel = tog('Cancel', false, () => this._calEndAdd());
        btns.add_child(cancel);
        let save = () => {
            grab();
            let t = f.title.trim();
            if (!t) { f.err = 'Give it a title'; this._fill(0); return; }
            let s0 = '', e0 = '';
            if (!f.allDay) {
                s0 = this._calParseTime(f.start); e0 = this._calParseTime(f.end);
                if (!s0) { f.err = 'Start time looks wrong (2:30 PM or 14:30)'; this._fill(0); return; }
                if (!e0) { let [h, m] = s0.split(':').map(Number); e0 = String((h + 1) % 24).padStart(2, '0') + ':' + String(m).padStart(2, '0'); }
            }
            // Let go of the keyboard and mouse straight away: the first save after a restart can take a while
            // (the calendar service has to start up), and nothing else should be blocked while it does
            let d = f.day;
            this._calSel = new Date(d.getFullYear(), d.getMonth(), d.getDate());
            this._calSaving = t;
            this._calEndAdd();
            let ds = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
            let argv = ['python3', GLib.build_filenamev([meta.path, 'add_event.py']), t, ds, f.allDay ? 'allday' : s0, f.allDay ? '' : e0];
            if (GLib.find_program_in_path('timeout')) argv = ['timeout', '60'].concat(argv);
            this._run(argv, (ok, out) => {
                if (this._destroyed) return;
                this._calSaving = null;
                let line = String(out || '').trim().split('\n').pop();
                if (ok && /^ok /.test(line)) {
                    if (this._cal) this._cal.key = '';   // reload so the new event shows
                } else {
                    let why = line.replace(/^error /, '') || (ok ? 'unknown error' : 'the calendar service did not answer');
                    try { Main.notify('M3 Island', 'Could not save \u201c' + t + '\u201d: ' + why); } catch (e) {}
                }
                this._refresh('calendar');
            });
        };
        let sb = tog('Save', true, save);
        btns.add_child(sb);
        page.add_child(btns);
        for (let e of [title, start, end]) if (e) e.clutter_text.connect('activate', save);
        for (let e of [title, start, end]) if (e) e.clutter_text.connect('key-press-event', (a, ev) => {
            if (ev.get_key_symbol() === Clutter.KEY_Escape) { this._calEndAdd(); return Clutter.EVENT_STOP; }
            return Clutter.EVENT_PROPAGATE;
        });
        this._calModal(true);
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => { try { if (title.get_stage()) global.stage.set_key_focus(title.clutter_text); } catch (e) {} return GLib.SOURCE_REMOVE; });
        return page;
    }

    _pSystem() {
        let sc = (n) => this._sc(n), c = this._c;
        let info = this._about();
        let page = this._col(4);
        page.y_align = Clutter.ActorAlign.CENTER;
        let top = this._row(4);
        let name = this._lbl(info.os, 14, c.fg, true);
        name.x_expand = true;
        top.add_child(name);
        let shoot = (what) => {
            this._closeIt(true);
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 380, () => { if (!this._destroyed) this._screenshot(what); return GLib.SOURCE_REMOVE; });
        };
        // one button per screen, numbered left to right ("P" marks the primary), then all screens, then a box
        let shotBtn = (label, icon, what, tip) => {
            let col = this._col(0);
            let l = this._lbl(label, 9, tip ? c.acc : c.faint, true);
            l.x_align = Clutter.ActorAlign.CENTER;
            col.add_child(l);
            col.add_child(this._drawn(icon, 18));
            let b = this._btn(col, () => shoot(what), 3);
            b.style = 'padding: ' + sc(2) + 'px ' + sc(4) + 'px; border-radius: ' + sc(10) + 'px;';
            return b;
        };
        let pi = Main.layoutManager.primaryIndex;
        let mons = this._shotMonitors();
        mons.forEach((m, n) => top.add_child(shotBtn((m.i === pi && mons.length > 1 ? 'P' : '') + (n + 1), 'monitor', m, m.i === pi && mons.length > 1)));
        top.add_child(shotBtn('All', 'monitors', 'all'));
        top.add_child(shotBtn('Area', 'select', 'area'));
        page.add_child(top);
        let sub = this._lbl('', 11, c.faint);
        page.add_child(sub);
        let tiles = this._row(8);
        tiles.style += ' margin-top: ' + sc(4) + 'px;';
        let mk = (label) => {
            let t = this._card(null, null, 16, sc(8) + 'px ' + sc(10) + 'px');
            t.x_expand = true;
            t.style += ' spacing: ' + sc(3) + 'px;';
            let v = this._lbl('–', 17, c.fg, true);
            let b = this._bar(0);
            t.add_child(v); t.add_child(this._lbl(label, 10, c.faint)); t.add_child(b.track);
            tiles.add_child(t);
            return { v: v, b: b };
        };
        this._live.sys = { sub: sub, cpuT: mk('CPU temp'), gpuT: mk('GPU temp'), cpu: mk('CPU use'), mem: mk('Memory') };
        page.add_child(tiles);
        return page;
    }

    _pClip() {
        let sc = (n) => this._sc(n), c = this._c;
        let favTab = this._clipTab === 'favs';
        let page = this._col(4);
        let top = this._row(4);
        let tab = (id, txt) => {
            let on = (this._clipTab || 'recent') === id;
            let b = this._btn(this._lbl(txt, 12, on ? (c.light ? '#ffffff' : '#1c1b1f') : c.fg, true), () => { this._clipTab = id; this._fill(0); });
            b.style = 'padding: ' + sc(4) + 'px ' + sc(11) + 'px; background-color: ' + (on ? c.acc : 'rgba(127, 127, 127, 0.16)') + ';';
            return b;
        };
        top.add_child(tab('recent', 'Recent'));
        top.add_child(tab('favs', '★ Favourites'));
        top.add_child(this._spacer());
        let kbOn = this._oskVisible();
        let kb = this._row(6);
        kb.add_child(this._drawn('osk', 20));
        kb.add_child(this._lbl(kbOn ? 'Hide' : 'Keyboard', 12, c.fg));
        let kbBtn = this._btn(kb, () => { this._toggleOsk(); this._debounce('osk', 400, () => this._refresh('clip')); });
        kbBtn.style = 'padding: ' + sc(4) + 'px ' + sc(12) + 'px ' + sc(4) + 'px ' + sc(10) + 'px; background-color: rgba(127, 127, 127, ' + (kbOn ? 0.32 : 0.16) + ');';
        top.add_child(kbBtn);
        page.add_child(top);
        let favs = this._clipFavs();
        let items = favTab ? favs : this._clipItems();
        if (!items.length) {
            let e = this._lbl(favTab ? 'No favourites yet. Tap ☆ on a recent copy to keep it here.' : 'Nothing copied yet', 12, c.faint);
            e.x_align = Clutter.ActorAlign.CENTER;
            e.style += ' padding-top: ' + sc(18) + 'px;';
            page.add_child(e);
        }
        for (let text of items.slice(0, 3)) {
            let isFav = favs.indexOf(text) >= 0;
            let l = this._lbl(text.replace(/\s+/g, ' ').trim(), 12, c.dim);
            l.x_expand = true;
            let row = this._row(4);
            row.add_child(l);
            let star = this._btn(this._lbl(isFav ? '★' : '☆', 14, isFav ? c.acc : c.faint, true), () => this._clipToggleFav(text), 2);
            row.add_child(star);
            let card = this._card(row, () => { this._clipSet(text); l.text = 'Copied'; }, 12, sc(4) + 'px ' + sc(6) + 'px ' + sc(4) + 'px ' + sc(12) + 'px');
            page.add_child(card);
        }
        return page;
    }

    // Favourites: the dock's list when it's running (so both show the same), otherwise the island's own file
    _clipFavs() {
        let d = this._dock();
        if (d && d._clip && Array.isArray(d._clip.favs)) return d._clip.favs;
        if (!this._favs) {
            this._favs = [];
            try {
                let txt = this._read(GLib.build_filenamev([GLib.get_user_config_dir(), 'm3-island', 'favorites.json']));
                let a = txt ? JSON.parse(txt) : [];
                if (Array.isArray(a)) this._favs = a.filter(x => typeof x === 'string').slice(0, 100);
            } catch (e) {}
        }
        return this._favs;
    }

    _clipToggleFav(text) {
        let d = this._dock();
        if (d && typeof d._toggleFav === 'function' && d._clip && Array.isArray(d._clip.favs)) { try { d._toggleFav(text); } catch (e) {} }
        else {
            let f = this._clipFavs();
            let i = f.indexOf(text);
            if (i >= 0) f.splice(i, 1); else f.unshift(text);
            try {
                let dir = GLib.build_filenamev([GLib.get_user_config_dir(), 'm3-island']);
                GLib.mkdir_with_parents(dir, 0o700);
                let path = GLib.build_filenamev([dir, 'favorites.json']);
                GLib.file_set_contents(path, JSON.stringify(f.slice(0, 100)));
                GLib.chmod(path, 0o600);
            } catch (e) { global.logError('M3 Island: saving favourites: ' + e); }
        }
        this._refresh('clip');
    }

    _pNotifs() {
        let sc = (n) => this._sc(n), c = this._c;
        let list = this._notifList();
        let page = this._col(5);
        let top = this._row(6);
        let t = this._lbl(list.length ? 'Notifications · ' + list.length : 'Notifications', 14, c.fg, true);
        t.x_expand = true;
        top.add_child(t);
        if (list.length) {
            let clr = this._btn(this._lbl('Clear all', 12, c.fg), () => this._notifClear());
            clr.style = 'padding: ' + sc(5) + 'px ' + sc(12) + 'px; background-color: rgba(127, 127, 127, 0.16);';
            top.add_child(clr);
        }
        page.add_child(top);
        if (!list.length) {
            let e = this._lbl('You\u2019re all caught up', 12, c.faint);
            e.x_align = Clutter.ActorAlign.CENTER;
            e.style += ' padding-top: ' + sc(18) + 'px;';
            page.add_child(e);
        }
        let enter = this._notifEnter;
        this._notifEnter = false;
        list.slice(0, 2).forEach((e, i) => {
            let card = this._swipeCard(e);
            page.add_child(card);
            if (enter && i === 1 && typeof card.ease === 'function') {   // the next one in line arrives from below
                card.opacity = 0;
                card.translation_y = sc(14);
                card.ease({ opacity: 255, translation_y: 0, duration: 260, mode: Clutter.AnimationMode.EASE_OUT_CUBIC });
            }
        });
        if (list.length > 2) {
            let more = this._lbl('+' + (list.length - 2) + ' more · swipe a card away to clear it', 10, c.faint);
            more.x_align = Clutter.ActorAlign.CENTER;
            page.add_child(more);
        }
        return page;
    }

    // A notification card you can swipe away (Material 3 style): it lifts while you drag it, a red "clear"
    // strip shows underneath, and past about a third of the way it flies off; the next one slides up into its place.
    _swipeCard(e) {
        let sc = (n) => this._sc(n), c = this._c;
        let r = sc(14);
        // Placed by hand (no layout "fill"/"expand", which Cinnamon handled inconsistently): the card has the page's
        // exact width, and the red strip is given the card's exact size whenever that changes
        let wrap = new St.Widget();
        wrap.clip_to_allocation = true;   // (so it can fold away cleanly after a swipe)
        let cw = this._openW() - 2 * sc(16);
        // underneath: the red strip with a bin on whichever side is being uncovered
        let under = new St.BoxLayout();
        under.style = 'background-color: #ffdad6; border-radius: ' + r + 'px; padding: 0 ' + sc(14) + 'px;';
        under.opacity = 0;
        let binL = new St.Icon({ icon_name: 'user-trash-symbolic', icon_size: sc(16) });
        let binR = new St.Icon({ icon_name: 'user-trash-symbolic', icon_size: sc(16) });
        for (let b of [binL, binR]) { b.style = 'color: #93000a;'; b.y_align = Clutter.ActorAlign.CENTER; }
        under.add_child(binL);
        under.add_child(this._spacer());
        under.add_child(binR);
        wrap.add_child(under);
        // on top: the card itself (solid, so the strip only shows where it's moved away)
        let card = new St.BoxLayout({ vertical: true, reactive: true, track_hover: true });
        card.width = cw;
        // lifted = a slightly lighter surface (no drawn shadow: a shadow moving inside the island left smears)
        let base = (lift) => 'border-radius: ' + r + 'px; padding: ' + sc(6) + 'px ' + sc(12) + 'px; spacing: ' + sc(1) + 'px; background-color: ' +
            this._mix(c.bgRgb, c.fgRgb, lift ? 0.22 : 0.12) + ';';
        card.style = base(false);
        card.add_child(this._lbl((e.app ? e.app + ' · ' : '') + (e.time || ''), 10, c.faint));
        card.add_child(this._lbl(e.title || e.body, 13, c.fg, true));
        if (e.title && e.body) card.add_child(this._lbl(e.body.replace(/\s+/g, ' '), 12, c.dim));
        wrap.add_child(card);
        let fitUnder = () => { if (card.height > 0) under.set_size(cw, card.height); };
        let fitKey = 'swfit' + (this._swN = (this._swN || 0) + 1) % 1000;
        card.connect('notify::height', () => this._debounce(fitKey, 0, fitUnder));
        under.set_size(cw, 1);
        let gone = (dir) => {   // fly off, then close the gap so the next one slides up
            this._dragging = false;
            card.ease({ translation_x: dir * (wrap.width + sc(40)), opacity: 0, duration: 200, mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: () => {
                    let h = wrap.height;
                    wrap.height = h;
                    under.opacity = 0;
                    wrap.ease({ height: 0, opacity: 0, duration: 220, mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                        onComplete: () => { this._notifEnter = true; this._notifDismiss(e); } });
                } });
        };
        card.connect('button-press-event', (a, ev) => {
            if (ev.get_button() !== 1 || this._swipeTimer) return Clutter.EVENT_PROPAGATE;
            let [x0] = global.get_pointer();
            let moved = false, dx = 0;
            this._dragging = true;
            card.remove_all_transitions();
            // follow the pointer while the button is held (polled: works the same on every Cinnamon)
            this._swipeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 12, () => {
                if (this._destroyed || !card.get_stage()) { this._swipeTimer = 0; this._dragging = false; return GLib.SOURCE_REMOVE; }
                let [x, , mods] = global.get_pointer();
                dx = x - x0;
                if (!moved && Math.abs(dx) > sc(4)) { moved = true; card.style = base(true); }
                if (moved) {
                    card.translation_x = dx;
                    under.opacity = Math.min(255, Math.round(Math.abs(dx) / sc(40) * 255));
                    binL.opacity = dx > 0 ? 255 : 0;
                    binR.opacity = dx < 0 ? 255 : 0;
                }
                if (mods & Clutter.ModifierType.BUTTON1_MASK) return GLib.SOURCE_CONTINUE;
                // let go
                this._swipeTimer = 0;
                card.style = base(false);
                if (!moved) { this._dragging = false; gone(1); return GLib.SOURCE_REMOVE; }   // a plain tap clears it too
                if (Math.abs(dx) > wrap.width * 0.33) gone(dx > 0 ? 1 : -1);
                else {
                    this._dragging = false;
                    card.ease({ translation_x: 0, duration: 320, mode: Clutter.AnimationMode.EASE_OUT_BACK });
                    under.ease({ opacity: 0, duration: 200, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
                }
                return GLib.SOURCE_REMOVE;
            });
            return Clutter.EVENT_STOP;
        });
        return wrap;
    }

    // a colour between two rgb arrays, as css
    _mix(a, b, t) {
        let m = (i) => Math.round(a[i] + (b[i] - a[i]) * t);
        return 'rgb(' + m(0) + ', ' + m(1) + ', ' + m(2) + ')';
    }

    // ---------- the once-a-second tick: clock-independent live bits ----------
    _tick() {
        if (this._destroyed) return;
        this._clkTick();
        this._wxN = ((this._wxN || 0) + 1) % 600;
        if (this._wxN === 5) this._wxRefresh(false);   // shortly after start, then every 10 minutes (fetches at most every 20)
        if (this._dock()) {   // the dock owns the list and the theme; keep in step
            this._count();
            this._n2 = ((this._n2 || 0) + 1) % 3;
            if (this._n2 === 0) this._accentCheck();
        }
        if (this._g('page-timer') !== false && this._gem && this._gem.tmr && this._gemLeft() <= 0) { this._gemRead(); }
        if (this._open) this._tickPage(false);
    }

    _tickPage(first) {
        let L = this._live;
        if (!this._open || !L) return;
        this._n = ((this._n || 0) + 1) % 1000;
        if (L.music && L.music.bar) {
            let M = L.music;
            this._mprisPosition((us) => {
                if (this._live !== L || us === null) return;
                M.pos.text = this._fmt(us / 1e6);
                if (M.len > 0) M.bar.sync(us, M.len);
                this._mpLast = { title: M.title, len: M.len, us: us, t: GLib.get_monotonic_time() };
            });
        }
        if (L.musicPage && this._n % 2 === 0) {   // players that don't announce changes still get noticed
            if (this._mp && this._mp.cur && L.music) this._mprisFetch(this._mp.cur); else this._mprisScan();
        }
        if (L.timer) {
            let left = this._gemLeft();
            if (left <= 0) { this._gemRead(); this._refresh('pages'); return; }
            L.timer.big.text = this._fmt(Math.ceil(left / 1000));
        }
        if (L.sys && (first || this._n % 2 === 0)) this._sysUpdate(L.sys);
    }

    // ---------- clock ----------
    _use24() {
        let f = this._g('time-format');
        if (f === '24') return true;
        if (f === '12') return false;
        try { return this._iface ? this._iface.get_boolean('clock-use-24h') : false; } catch (e) { return false; }
    }

    _clock() {
        let t = GLib.DateTime.new_now_local().format(this._use24() ? '%H:%M' : '%-I:%M%P');
        if (this.timeLbl.text !== t) this.timeLbl.text = t;
    }

    // ---------- keyboard layout ----------
    _inputMgr() { return imports.ui.keyboardManager.getInputSourceManager(); }

    _kbRead() {
        try {
            if (this._kbSet === undefined) {
                let src = Gio.SettingsSchemaSource.get_default();
                this._kbSet = (src && src.lookup('org.cinnamon.desktop.input-sources', true)) ? new Gio.Settings({ schema_id: 'org.cinnamon.desktop.input-sources' }) : null;
                if (this._kbSet) for (let s of ['changed::sources', 'changed::current']) this._connect(this._kbSet, s, () => this._kb());
                try { this._connect(this._inputMgr(), 'current-source-changed', () => this._kb()); } catch (e) {}
            }
            if (!this._kbSet) return null;
            let srcs = this._kbSet.get_value('sources').deep_unpack();
            let cur = Number(this._kbSet.get_value('current').deep_unpack()) || 0;
            try { let cs = this._inputMgr().currentSource; if (cs && typeof cs.index === 'number') cur = cs.index; } catch (e) {}
            let list = srcs.map(x => {
                let base = String(x[1] || '').split('+')[0].split(':')[0].toLowerCase();
                return { label: KB_LANG[base] || base.slice(0, 2).toUpperCase() || '??' };
            });
            if (!list.length) return null;
            return { list: list, cur: Math.max(0, Math.min(list.length - 1, cur)) };
        } catch (e) { return null; }
    }

    _kb() {
        let info = this._kbRead();
        this.langLbl.text = info ? info.list[info.cur].label : 'EN';
    }

    _nextLayout() {
        let info = this._kbRead();
        if (!info || info.list.length < 2) return;
        let i = (info.cur + 1) % info.list.length;
        try { this._inputMgr().activateInputSourceIndex(i); return; } catch (e) {}
        try { this._kbSet.set_value('current', new GLib.Variant('u', i)); } catch (e) {}
    }

    // ---------- notifications ----------
    _onNotification(n) {
        if (this._dock()) {   // the dock keeps the list; just catch up once it has it
            this._debounce('dockcount', 80, () => { this._count(); this._refresh('notif'); });
            return;
        }
        try {
            let clean = s => String(s || '').replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();
            let body = n.bannerBodyText || n._bannerBodyText || '';
            let entry = { ref: n, app: n.source && n.source.title ? clean(n.source.title) : '', title: clean(n.title), body: clean(body).slice(0, 220),
                          time: GLib.DateTime.new_now_local().format(this._use24() ? '%H:%M' : '%-I:%M %p') };
            this._notifs = this._notifs.filter(e => e.ref !== n);
            this._notifs.unshift(entry);
            while (this._notifs.length > 50) { let old = this._notifs.pop(); try { old.ref.destroy(); } catch (x) {} }
            try { if (!n._m3islWatch) n._m3islWatch = n.connect('destroy', () => { this._notifs = this._notifs.filter(e => e.ref !== n); this._count(); this._refresh('notif'); }); } catch (e) {}
        } catch (e) { global.logError('M3 Island: notification: ' + e); }
        this._count();
        this._refresh('notif');
    }

    _notifList() {
        let d = this._dock();
        return d && Array.isArray(d._notifs) ? d._notifs : this._notifs;
    }

    _notifDismiss(e) {
        let d = this._dock();
        if (d && Array.isArray(d._notifs)) { d._notifs = d._notifs.filter(x => x !== e); try { d._updateBell(); } catch (x) {} }
        else this._notifs = this._notifs.filter(x => x !== e);
        this._count();
        this._refresh('notif');
    }

    _notifClear() {
        let d = this._dock();
        if (d && Array.isArray(d._notifs)) { d._notifs = []; try { d._updateBell(); if (d._isOpen && d._isOpen('notif')) d._fillList(); } catch (x) {} }
        else {
            let old = this._notifs;
            this._notifs = [];
            for (let e of old) { try { e.ref.destroy(); } catch (x) {} }
        }
        this._count();
        this._refresh('notif');
    }

    _count() {
        let n = this._notifList().length;
        let more = this._lastN !== undefined && n > this._lastN;
        this._lastN = n;
        let txt = n > 99 ? '99+' : String(n);
        if (this.badgeLbl.text !== txt) {
            this.badgeLbl.text = txt;
            this._badgeStyle();
            if (typeof this.badge.ease === 'function') {   // the number rolls up into place
                this.badge.remove_all_transitions();
                this.badge.scale_x = 1; this.badge.scale_y = 1;   // (never leave the bubble stuck at a pop size)
                this.badge.translation_y = this._sc(8);
                this.badge.opacity = 0;
                this.badge.ease({ translation_y: 0, opacity: 255, duration: 260, mode: Clutter.AnimationMode.EASE_OUT_CUBIC });
            }
        }
        if (more) this._ding();   // after the roll-up is set, so the two animations don't cancel each other
    }

    // The bell swings on its top like a little ding
    _ding() {
        // a real bell swing: hangs from the top, kicks out hard, then rocks back and forth and settles
        let b = this.bell;
        if (this._destroyed) return;
        if (this._dingId) { GLib.source_remove(this._dingId); this._dingId = 0; }
        b.set_pivot_point(0.5, 0.08);
        let t0 = GLib.get_monotonic_time(), A = 28, f = 4.2, tau = 0.34, dur = 1.5;
        this._dingId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            if (this._destroyed) { this._dingId = 0; return GLib.SOURCE_REMOVE; }
            let t = (GLib.get_monotonic_time() - t0) / 1e6;
            if (t >= dur) { b.rotation_angle_z = 0; this._dingId = 0; return GLib.SOURCE_REMOVE; }
            b.rotation_angle_z = A * Math.exp(-t / tau) * Math.sin(2 * Math.PI * f * t);
            return GLib.SOURCE_CONTINUE;
        });
        // the count gives a little pop as well
        if (this.badge.visible && typeof this.badge.ease === 'function') {
            this.badge.set_pivot_point(0.5, 0.5);
            this.badge.scale_x = 1.35; this.badge.scale_y = 1.35;
            this.badge.ease({ scale_x: 1, scale_y: 1, duration: 420, mode: Clutter.AnimationMode.EASE_OUT_BACK,
                              onStopped: () => { this.badge.scale_x = 1; this.badge.scale_y = 1; } });
        }
    }

    // ---------- clipboard + keyboard (shared with the dock when it's there) ----------
    _clipItems() {
        let d = this._dock();
        return d && d._clip && Array.isArray(d._clip.history) ? d._clip.history : this._clipHist;
    }

    _clipSet(text) {
        try { this._clipboard.set_text(St.ClipboardType.CLIPBOARD, text); } catch (e) {}
    }

    _clipPoll() {
        if (this._dock()) return;   // the dock keeps the history
        try {
            this._clipboard.get_text(St.ClipboardType.CLIPBOARD, (cb, text) => {
                if (this._destroyed || !text || !text.trim() || text.length > 50000 || text === this._clipHist[0]) return;
                this._clipHist = [text].concat(this._clipHist.filter(t => t !== text)).slice(0, 20);
                this._refresh('clip');
            });
        } catch (e) {}
    }

    _oskVisible() {
        let d = this._dock();
        if (d) return !!d._kbd;
        try { return !!(Main.virtualKeyboard && Main.virtualKeyboard.visible) || !!(Main.virtualKeyboardManager && Main.virtualKeyboardManager._keyboardVisible); } catch (e) { return false; }
    }

    _toggleOsk() {
        let d = this._dock();
        if (d && typeof d._toggleOsk === 'function') { try { d._toggleOsk(); } catch (e) {} return; }
        try {   // Cinnamon's own keyboard: switch it on if needed, then show / hide it
            let a11y = new Gio.Settings({ schema_id: 'org.cinnamon.desktop.a11y.applications' });
            if (!a11y.get_boolean('screen-keyboard-enabled')) a11y.set_boolean('screen-keyboard-enabled', true);
        } catch (e) {}
        try { Main.virtualKeyboardManager.manualToggle(); } catch (e) { global.logError('M3 Island: on-screen keyboard: ' + e); }
    }

    // ---------- microphone / camera / VPN ----------
    _privStart() {
        this._micCheck();
        try {
            let pr = new Gio.Subprocess({ argv: ['pactl', 'subscribe'], flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE });
            pr.init(null);
            this._subProc = pr;
            let rd = new Gio.DataInputStream({ base_stream: pr.get_stdout_pipe() });
            let next = () => rd.read_line_async(GLib.PRIORITY_LOW, null, (st, res) => {
                let line = null;
                try { [line] = st.read_line_finish_utf8(res); } catch (e) { line = null; }
                if (line === null || this._destroyed) return;
                if (/source/.test(line)) {
                    if (this._open && this._key === 'sensors') this._debounce('mic', 250, () => this._micCheck());
                    else this._micDirty = true;
                }
                next();
            });
            next();
        } catch (e) { this._micPoll = true; }
    }

    _micCheck() {
        if (this._micBusy) return;
        this._micBusy = true;
        this._run(['sh', '-c', "pactl get-source-mute @DEFAULT_SOURCE@ 2>/dev/null; echo '@@OUT'; pactl list source-outputs 2>/dev/null"], (ok, out) => {
            this._micBusy = false;
            if (this._destroyed) return;
            let parts = out.split('@@OUT');
            let muted = /Mute:\s*yes/i.test(parts[0] || '');
            let blocks = (parts[1] || '').split(/Source Output #\d+/).slice(1)
                .filter(b => !/Corked:\s*yes/i.test(b) && !/peak detect|cinnamon|volume control|pavucontrol|speech-dispatcher|cvc/i.test(b));
            let apps = blocks.map(b => ((b.match(/application\.name = "([^"]*)"/) || [])[1] || (b.match(/application\.process\.binary = "([^"]*)"/) || [])[1] || '').trim())
                .filter((n, i, a) => n && a.indexOf(n) === i);
            this._privSet({ mic: blocks.length > 0, muted: muted, micApps: apps });
        });
    }

    _micToggle() {
        try { Gio.Subprocess.new(['pactl', 'set-source-mute', '@DEFAULT_SOURCE@', 'toggle'], Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE); } catch (e) {}
        this._debounce('mic', 200, () => this._micCheck());
    }

    _privPoll() {
        if (this._micPoll) this._micCheck();
        this._privSet({ vpn: this._vpnUp() });
        let cam = false;
        try {
            let en = Gio.File.new_for_path('/dev').enumerate_children('standard::name', 0, null), f, guard = 0;
            while (guard++ < 4000 && (f = en.next_file(null))) if (/^video\d+$/.test(f.get_name())) { cam = true; break; }
            en.close(null);
        } catch (e) {}
        this._hasCam = cam;
        if (!cam) { this._privSet({ cam: false, camApps: [] }); return; }
        if (this._camBusy) return;
        this._camBusy = true;
        this._run(['sh', '-c', "find /proc/[0-9]*/fd -maxdepth 1 -lname '/dev/video*' 2>/dev/null"], (ok, out) => {
            this._camBusy = false;
            if (this._destroyed) return;
            let pids = [...new Set(out.split('\n').map(l => (l.match(/^\/proc\/(\d+)\//) || [])[1]).filter(x => x))];
            let apps = pids.map(p => this._read('/proc/' + p + '/comm')).filter(n => n).filter((n, i, a) => a.indexOf(n) === i);
            this._privSet({ cam: pids.length > 0, camApps: apps });
        });
    }

    _vpnUp() {
        let re = /^(tun\d*|tap\d*|wg[\w.-]*|ppp\d*|proton\w*|pvpn\d+|nordlynx|nordtun|vpn\w*|utun\d*|cscotun\d*|gpd\d+|.*mullvad.*)$/i;
        let skip = /^(lo|docker|br-|veth|virbr|lxc|tailscale|zt|ipv6leakintrf|pvpnksintrf)/i;
        try {
            let en = Gio.File.new_for_path('/sys/class/net').enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null), fi, guard = 0;
            while (guard++ < 256 && (fi = en.next_file(null)) !== null) {
                let n = fi.get_name();
                if (skip.test(n) || !re.test(n)) continue;
                let fl = parseInt(this._read('/sys/class/net/' + n + '/flags') || '1', 16);
                if (fl & 1) { en.close(null); return true; }
            }
            en.close(null);
        } catch (e) {}
        return false;
    }

    _privSet(o) {
        let changed = false;
        for (let k in o) {
            let a = JSON.stringify(this._priv[k]), b = JSON.stringify(o[k]);
            if (a !== b) { this._priv[k] = o[k]; changed = true; }
        }
        if (changed) this._refresh('sensors');
    }

    // ---------- calendar (Cinnamon's calendar server) ----------
    _calEnsure(day) {
        if (!this._cal) {
            this._cal = { events: new Map(), error: false, key: '' };
            let bus = Gio.DBus.session;
            let sub = (name, cb) => {
                try {
                    let id = bus.signal_subscribe('org.cinnamon.CalendarServer', null, name, '/org/cinnamon/CalendarServer', null,
                        Gio.DBusSignalFlags.NONE, (c, s, p, i, sig, params) => { try { cb(params); } catch (e) {} });
                    this._busSubs.push(id);
                } catch (e) {}
            };
            sub('EventsAddedOrUpdated', (p) => {
                let arr = unpackVariant(p)[0];
                if (!Array.isArray(arr)) return;
                for (let ev of arr) { let e = this._calParse(ev); if (e) this._cal.events.set(e.id, e); }
                this._cal.error = false;
                this._refresh('calendar');
            });
            sub('EventsRemoved', (p) => {
                let v = unpackVariant(p)[0];
                for (let id of Array.isArray(v) ? v : String(v || '').split('::')) this._cal.events.delete(id);
                this._refresh('calendar');
            });
            sub('ClientDisappeared', () => { this._cal.events.clear(); this._refresh('calendar'); });
        }
        // load the whole month of the day being looked at (plus a day either side), refreshed daily or on demand
        let n = new Date(), d = day || n;
        let key = d.getFullYear() + '-' + d.getMonth() + '|' + n.getDate();
        if (this._cal.key === key) return;
        this._cal.key = key;
        this._cal.events.clear();
        let t0 = Math.floor(new Date(d.getFullYear(), d.getMonth(), 0).getTime() / 1000);
        let t1 = Math.floor(new Date(d.getFullYear(), d.getMonth() + 1, 2).getTime() / 1000);
        let call = (iface, sig) => {
            let args;
            try { args = new GLib.Variant('(' + sig + ')', sig.split('').map((ch, i) => ch === 'b' ? true : [t0, t1][i])); }
            catch (e) { args = new GLib.Variant('(xxb)', [t0, t1, true]); }
            Gio.DBus.session.call('org.cinnamon.CalendarServer', '/org/cinnamon/CalendarServer', iface, 'SetTimeRange', args, null,
                Gio.DBusCallFlags.NONE, 15000, null, (c, res) => {
                    try { c.call_finish(res); } catch (e) { if (this._cal) { this._cal.error = true; this._refresh('calendar'); } }
                });
        };
        Gio.DBus.session.call('org.cinnamon.CalendarServer', '/org/cinnamon/CalendarServer', 'org.freedesktop.DBus.Introspectable', 'Introspect',
            null, null, Gio.DBusCallFlags.NONE, 8000, null, (c, res) => {
                if (this._destroyed) return;
                let iface = 'org.cinnamon.CalendarServer', sig = 'xxb';
                try {
                    let xml = c.call_finish(res).get_child_value(0).get_string()[0];
                    let m = xml.match(/<interface name="([^"]*CalendarServer[^"]*)">([\s\S]*?)<\/interface>/);
                    if (m) {
                        iface = m[1];
                        let meth = m[2].match(/<method name="SetTimeRange">([\s\S]*?)<\/method>/);
                        if (meth) {
                            let s = '', re = /<arg\s+([^>]*?)\/?>/g, a;
                            while ((a = re.exec(meth[1])) !== null) {
                                if (a[1].indexOf('direction="in"') < 0) continue;
                                let t = a[1].match(/type="([^"]+)"/);
                                if (t) s += t[1];
                            }
                            if (s.length === 3) sig = s;
                        }
                    }
                } catch (e) {}
                call(iface, sig);
            });
    }

    _calParse(ev) {
        if (!Array.isArray(ev)) return null;
        let strs = ev.filter(x => typeof x === 'string'), nums = ev.filter(x => typeof x === 'number');
        let allDay = ev.some(x => x === true);
        if (strs.length < 2 || nums.length < 2) return null;
        let id = strs[0], color = '', summary = '';
        if (strs.length >= 3) { color = strs[1]; summary = strs[2]; } else summary = strs[1];
        let sd = new Date(nums[0] * 1000), ed = new Date(nums[1] * 1000);
        if (allDay) {
            let conv = (d) => (d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && (d.getHours() !== 0 || d.getMinutes() !== 0))
                ? new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) : d;
            sd = conv(sd); ed = conv(ed);
            if (ed.getTime() <= sd.getTime()) ed = new Date(sd.getFullYear(), sd.getMonth(), sd.getDate() + 1);
        }
        return { id: id, color: /^#[0-9a-f]{3,8}$|^rgb/i.test(color) ? color : '', summary: summary, allDay: allDay, s: sd, e: ed };
    }

    _eventsOn(day) {
        if (!this._cal) return [];
        let ds = new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime(), de = ds + 86400000;
        let out = [];
        for (let ev of this._cal.events.values()) {
            let s = ev.s.getTime(), e = ev.e.getTime();
            if (s < de && (e > ds || s >= ds)) out.push(ev);
        }
        return out.sort((a, b) => (b.allDay - a.allDay) || (a.s.getTime() - b.s.getTime()));
    }

    _openCalendarApp() {
        this._closeIt(true);
        let app = null;
        try { app = Gio.AppInfo.get_default_for_type('text/calendar', false); } catch (e) {}
        try {
            if (app) { app.launch([], null); return; }
            for (let cmd of ['gnome-calendar', 'thunderbird', 'evolution']) {
                if (GLib.find_program_in_path(cmd)) { Gio.Subprocess.new([cmd], Gio.SubprocessFlags.NONE); return; }
            }
        } catch (e) {}
    }

    // ---------- system ----------
    _about() {
        if (this._sysInfo) return this._sysInfo;
        let rel = this._read('/etc/os-release') || '';
        let m = /^PRETTY_NAME="?([^"\n]*)"?/m.exec(rel);
        let c = /^model name\s*:\s*(.*)$/m.exec(this._read('/proc/cpuinfo') || '');
        this._sysInfo = {
            os: m ? m[1] : 'Linux', host: GLib.get_host_name(),
            kernel: (this._read('/proc/sys/kernel/osrelease') || '').split('-')[0],
            cpu: c ? c[1].replace(/\((R|TM)\)/gi, '').replace(/\s+(\d+-Core|CPU|Processor)\b.*$/i, '').replace(/\s+/g, ' ').trim() : '',
        };
        return this._sysInfo;
    }

    // Same sensor choice as the Silver CPU / GPU desklets
    _sensors() {
        if (this._sens) return this._sens;
        let names = [];
        try {
            let en = Gio.File.new_for_path('/sys/class/hwmon').enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null), f, guard = 0;
            while (guard++ < 64 && (f = en.next_file(null)) !== null) names.push('/sys/class/hwmon/' + f.get_name());
            en.close(null);
        } catch (e) {}
        let cpu = [], gpu = null;
        for (let dir of names) {
            let name = this._read(dir + '/name');
            if (!name) continue;
            let rank = { k10temp: 1, zenpower: 1, coretemp: 1, cpu_thermal: 2, soc_thermal: 2, acpitz: 4 }[name];
            if (rank) {
                let best = null, bs = 99;
                for (let i = 1; i <= 16; i++) {
                    let p = dir + '/temp' + i + '_input';
                    if (!GLib.file_test(p, GLib.FileTest.EXISTS)) continue;
                    let l = this._read(dir + '/temp' + i + '_label') || '';
                    let s = /Tdie|Package/i.test(l) ? 0 : /Tctl/i.test(l) ? 1 : (i === 1 ? 2 : 5);
                    if (s < bs) { bs = s; best = p; }
                }
                if (best) cpu.push({ r: rank * 10 + bs, p: best });
            }
            if (['amdgpu', 'nouveau', 'radeon', 'xe', 'i915'].indexOf(name) >= 0) {
                let ins = {};
                for (let i = 1; i <= 8; i++) {
                    let p = dir + '/temp' + i + '_input';
                    if (!GLib.file_test(p, GLib.FileTest.EXISTS)) continue;
                    ins[(this._read(dir + '/temp' + i + '_label') || (i === 1 ? 'edge' : 't' + i)).toLowerCase()] = p;
                }
                let p = ins.edge || ins.junction || Object.values(ins)[0];
                if (!p) continue;
                let score = (ins.junction ? 2 : 0) + (ins.mem ? 2 : 0) + (GLib.file_test(dir + '/fan1_input', GLib.FileTest.EXISTS) ? 1 : 0) + (name === 'amdgpu' || name === 'nouveau' ? 1 : 0);
                if (!gpu || score > gpu.score) gpu = { kind: 'sysfs', p: p, score: score };
            }
        }
        if (!cpu.length) for (let i = 0; i < 16; i++) {
            let type = this._read('/sys/class/thermal/thermal_zone' + i + '/type');
            if (type === null) continue;
            cpu.push({ r: type === 'x86_pkg_temp' ? 30 : (/cpu|soc/i.test(type) ? 35 : 45), p: '/sys/class/thermal/thermal_zone' + i + '/temp' });
        }
        cpu.sort((a, b) => a.r - b.r);
        if (!gpu && GLib.find_program_in_path('nvidia-smi')) gpu = { kind: 'nvidia' };
        this._sens = { cpu: cpu.length ? cpu[0].p : null, gpu: gpu };
        return this._sens;
    }

    _sysUpdate(S) {
        let c = this._c, info = this._about(), sens = this._sensors();
        let up = parseFloat((this._read('/proc/uptime') || '0').split(' ')[0]) || 0;
        let d = Math.floor(up / 86400), h = Math.floor(up % 86400 / 3600), mi = Math.floor(up % 3600 / 60);
        S.sub.text = [info.host, info.cpu, info.kernel ? 'Kernel ' + info.kernel : '', 'Up ' + (d ? d + 'd ' : '') + (d || h ? h + 'h ' : '') + mi + 'm'].filter(x => x).join('  ·  ');
        let temp = (tile, v) => {
            if (v === null || !(v > 0)) { tile.v.text = '–'; tile.b.set(0); return; }
            tile.v.text = Math.round(v) + '°C';
            tile.b.set((v - 25) / 75, v >= 85 ? '#ff5c5c' : v >= 70 ? '#ffb340' : c.acc);
        };
        let ct = sens.cpu ? parseFloat(this._read(sens.cpu)) : NaN;
        temp(S.cpuT, isNaN(ct) ? null : ct / 1000);
        if (sens.gpu && sens.gpu.kind === 'sysfs') {
            let g = parseFloat(this._read(sens.gpu.p));
            temp(S.gpuT, isNaN(g) ? null : g / 1000);
        } else if (sens.gpu && sens.gpu.kind === 'nvidia') {
            temp(S.gpuT, this._nv === undefined ? null : this._nv);
            if (!this._nvBusy) {
                this._nvBusy = true;
                this._run(['nvidia-smi', '--query-gpu=temperature.gpu', '--format=csv,noheader,nounits'], (ok, out) => {
                    this._nvBusy = false;
                    let v = parseFloat(out.split('\n')[0]);
                    this._nv = ok && !isNaN(v) ? v : null;
                });
            }
        } else temp(S.gpuT, null);
        let st = /^cpu\s+(.*)$/m.exec(this._read('/proc/stat') || '');
        if (st) {
            let v = st[1].trim().split(/\s+/).map(Number);
            let idle = (v[3] || 0) + (v[4] || 0), tot = v.reduce((a, b) => a + (b || 0), 0);
            let p = this._cpuPrev;
            this._cpuPrev = [idle, tot];
            if (p && tot > p[1]) {
                let u = 1 - (idle - p[0]) / (tot - p[1]);
                S.cpu.v.text = Math.round(u * 100) + '%';
                S.cpu.b.set(u);
            }
        }
        let mem = this._read('/proc/meminfo') || '';
        let kb = (k) => { let m = new RegExp('^' + k + ':\\s+(\\d+)', 'm').exec(mem); return m ? Number(m[1]) : 0; };
        let tot = kb('MemTotal'), av = kb('MemAvailable');
        if (tot > 0) {
            S.mem.v.text = ((tot - av) / 1048576).toFixed(1) + ' / ' + Math.round(tot / 1048576) + ' GB';
            S.mem.b.set((tot - av) / tot);
        }
    }

    // ---------- screenshots: the same system as the M3 Mint Dock's header ----------
    // area = false: the screen the island is on; area = true: draw a box over the screen
    // what: 'area' (draw a box), 'all' (every screen), or one monitor {x, y, width, height}
    _screenshot(what) {
        if (what === 'area' || what === true) { this._shotSelectArea(); return; }
        if (what === 'all') { this._shotCapture(null); return; }
        let m = what && typeof what === 'object' ? what : Main.layoutManager.primaryMonitor;
        if (m) this._shotCapture({ x: m.x, y: m.y, width: m.width, height: m.height });
    }

    // the screens left to right (then top to bottom), each with its Cinnamon index
    _shotMonitors() {
        let ms = (Main.layoutManager.monitors || []).map((m, i) => ({ x: m.x, y: m.y, width: m.width, height: m.height, i: i }));
        ms.sort((a, b) => a.x - b.x || a.y - b.y);
        return ms.slice(0, 6);
    }

    _shotPath() {
        let dir = String(this._g('shot-dir') || '').trim();
        if (dir.startsWith('file://')) { try { dir = Gio.File.new_for_uri(dir).get_path(); } catch (e) { dir = ''; } }
        if (dir.startsWith('~')) dir = GLib.get_home_dir() + dir.slice(1);
        if (!dir) {
            let pics = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_PICTURES) || GLib.build_filenamev([GLib.get_home_dir(), 'Pictures']);
            dir = GLib.build_filenamev([pics, 'Screenshots']);
        }
        GLib.mkdir_with_parents(dir, 0o755);
        let stamp = GLib.DateTime.new_now_local().format('%Y-%m-%d %H-%M-%S');
        let path = GLib.build_filenamev([dir, 'Screenshot from ' + stamp + '.png']);
        let n = 2;
        while (n < 1000 && GLib.file_test(path, GLib.FileTest.EXISTS)) path = GLib.build_filenamev([dir, 'Screenshot from ' + stamp + ' (' + n++ + ').png']);
        return path;
    }

    _shotCapture(rect) {
        let file = this._shotPath();
        let cursor = this._g('shot-cursor') === true, clip = this._g('shot-clip') !== false;
        let done = (obj, ok, area) => this._shotDone(ok, file, area || rect);
        let shot = new imports.gi.Cinnamon.Screenshot();
        try {
            if (rect) shot.screenshot_area(cursor, rect.x, rect.y, rect.width, rect.height, file, clip, done);
            else shot.screenshot(cursor, file, clip, done);
        } catch (e) {
            try {   // older Cinnamon: no clipboard argument
                if (rect) shot.screenshot_area(cursor, rect.x, rect.y, rect.width, rect.height, file, done);
                else shot.screenshot(cursor, file, done);
            } catch (e2) { global.logError('M3 Island: screenshot: ' + e2); Main.notify('M3 Island', 'Screenshot failed.'); }
        }
    }

    _shotDone(ok, file, area) {
        if (!ok) { Main.notify('M3 Island', 'Screenshot failed.'); return; }
        try { if (area) new imports.ui.flashspot.Flashspot(area).fire(); } catch (e) {}
        try {
            let snd = GLib.build_filenamev([meta.path, 'sounds', 'shutter.wav']);
            if (GLib.find_program_in_path('paplay')) Gio.Subprocess.new(['paplay', snd], Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {}
        try {
            Gio.Subprocess.new(['notify-send', '-a', 'M3 Island', '-i', file, 'Screenshot saved',
                GLib.path_get_basename(file) + (this._g('shot-clip') !== false ? '\nAlso copied to the clipboard.' : '')],
                Gio.SubprocessFlags.NONE);
        } catch (e) {}
    }

    // Draw-a-box selection over every screen, in the accent colour. Esc or right-click cancels.
    _shotSelectArea() {
        let c = this._c;
        let acc = c.accRgb.map(v => v / 255);
        let lum = (0.2126 * c.accRgb[0] + 0.7152 * c.accRgb[1] + 0.0722 * c.accRgb[2]) / 255;
        let onc = lum > 0.55 ? [0.11, 0.11, 0.12] : [1, 1, 1];
        let W = global.stage.width, H = global.stage.height;
        let ov = new St.DrawingArea({ reactive: true, can_focus: true });
        ov.set_size(W, H);
        ov.set_position(0, 0);
        let sel = null, start = null;
        let rr = (cr, x0, y0, x1, y1, r) => {
            cr.newSubPath();
            cr.arc(x1 - r, y0 + r, r, -Math.PI / 2, 0);
            cr.arc(x1 - r, y1 - r, r, 0, Math.PI / 2);
            cr.arc(x0 + r, y1 - r, r, Math.PI / 2, Math.PI);
            cr.arc(x0 + r, y0 + r, r, Math.PI, Math.PI * 1.5);
            cr.closePath();
        };
        let chip = (cr, str, x, y, size, bg, fg) => {
            cr.selectFontFace('Sans', Cairo.FontSlant.NORMAL, Cairo.FontWeight.BOLD);
            cr.setFontSize(size);
            let e = cr.textExtents(str);
            let pw = e.width + size * 1.4, ph = size * 1.9;
            rr(cr, x, y, x + pw, y + ph, ph / 2);
            cr.setSourceRGBA(bg[0], bg[1], bg[2], 1); cr.fill();
            cr.setSourceRGBA(fg[0], fg[1], fg[2], 1);
            cr.moveTo(x + size * 0.7, y + ph / 2 - e.yBearing - e.height / 2);
            cr.showText(str);
            return [pw, ph];
        };
        ov.connect('repaint', (a) => {
            let cr = a.get_context();
            try {
                cr.setOperator(Cairo.Operator.CLEAR); cr.paint(); cr.setOperator(Cairo.Operator.OVER);
                cr.setSourceRGBA(0, 0, 0, 0.4); cr.paint();
                let s = Number(this._g('scale')) || 1;
                if (sel && sel.width > 0 && sel.height > 0) {
                    cr.save(); cr.setOperator(Cairo.Operator.CLEAR);
                    cr.rectangle(sel.x, sel.y, sel.width, sel.height); cr.fill(); cr.restore();
                    cr.setSourceRGBA(acc[0], acc[1], acc[2], 1); cr.setLineWidth(2);
                    cr.rectangle(sel.x + 1, sel.y + 1, sel.width - 2, sel.height - 2); cr.stroke();
                    for (let [cx, cy] of [[sel.x, sel.y], [sel.x + sel.width, sel.y], [sel.x, sel.y + sel.height], [sel.x + sel.width, sel.y + sel.height]]) {
                        cr.newSubPath(); cr.arc(cx, cy, 5, 0, 2 * Math.PI); cr.fill();
                    }
                    let size = 13 * s;
                    let ly = sel.y + sel.height + 8;
                    if (ly + size * 1.9 + 4 > H) ly = sel.y - size * 1.9 - 8;
                    chip(cr, sel.width + ' × ' + sel.height, sel.x, ly, size, acc, onc);
                }
                let pm = Main.layoutManager.primaryMonitor;
                let size = 15 * s, str = 'Drag to select   ·   Esc to cancel';
                cr.selectFontFace('Sans', Cairo.FontSlant.NORMAL, Cairo.FontWeight.BOLD);
                cr.setFontSize(size);
                let tw = cr.textExtents(str).width + size * 1.4;
                chip(cr, str, pm.x + (pm.width - tw) / 2, pm.y + 60 * s, size, acc, onc);
            } catch (e) {}
            cr.$dispose();
        });
        let finish = (rect) => {
            if (this._shotFinish !== finish) return;   // (only once)
            this._shotFinish = null;
            try { Main.popModal(ov); } catch (e) {}
            ov.destroy();
            if (rect) GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => { if (!this._destroyed) this._shotCapture(rect); return GLib.SOURCE_REMOVE; });
        };
        ov.connect('button-press-event', (a, e) => {
            if (e.get_button() !== 1) { finish(null); return Clutter.EVENT_STOP; }
            let [x, y] = e.get_coords();
            start = [x, y]; sel = { x: x, y: y, width: 0, height: 0 };
            ov.queue_repaint();
            return Clutter.EVENT_STOP;
        });
        ov.connect('motion-event', (a, e) => {
            if (!start) return Clutter.EVENT_STOP;
            let [x, y] = e.get_coords();
            sel = { x: Math.round(Math.min(x, start[0])), y: Math.round(Math.min(y, start[1])),
                    width: Math.round(Math.abs(x - start[0])), height: Math.round(Math.abs(y - start[1])) };
            ov.queue_repaint();
            return Clutter.EVENT_STOP;
        });
        ov.connect('button-release-event', () => {
            if (!start) return Clutter.EVENT_STOP;
            finish(sel && sel.width > 4 && sel.height > 4 ? sel : null);
            return Clutter.EVENT_STOP;
        });
        ov.connect('key-press-event', (a, e) => {
            if (e.get_key_symbol() === Clutter.KEY_Escape) finish(null);
            return Clutter.EVENT_STOP;
        });
        if (this._shotFinish) this._shotFinish(null);   // never two selections at once
        this._shotFinish = finish;
        Main.uiGroup.add_child(ov);
        let grabbed = false;
        try { grabbed = Main.pushModal(ov) !== false; } catch (e) { grabbed = false; }
        if (!grabbed) {   // something else holds the mouse (a menu, say): don't leave a dimmed screen we can't control
            this._shotFinish = null;
            ov.destroy();
            try { Main.notify('M3 Island', 'Couldn\u2019t start the area screenshot \u2014 close any open menu and try again.'); } catch (e) {}
            return;
        }
        global.stage.set_key_focus(ov);
        try { global.set_cursor(imports.gi.Cinnamon.Cursor.CROSSHAIR); } catch (e) {}
        ov.connect('destroy', () => { try { global.unset_cursor(); } catch (e) {} });
    }

    // ---------- music (MPRIS) ----------
    // Plain D-Bus calls and signals (no proxies): every player's properties are fetched with GetAll and kept
    // up to date from PropertiesChanged, and re-read while the music page is open in case a player stays quiet.
    _mprisStart() {
        this._mp = { players: {}, cur: null };
        let bus = Gio.DBus.session;
        try {
            this._busSubs.push(bus.signal_subscribe('org.freedesktop.DBus', 'org.freedesktop.DBus', 'NameOwnerChanged', '/org/freedesktop/DBus', null,
                Gio.DBusSignalFlags.NONE, (c, s, p, i, sig, params) => {
                    let [name, , newO] = params.deep_unpack();
                    if (!name.startsWith('org.mpris.MediaPlayer2.')) return;
                    if (!newO) this._mprisRemove(name);
                    else { this._mprisRemove(name); this._mprisAdd(name, newO); }
                }));
            this._busSubs.push(bus.signal_subscribe(null, 'org.freedesktop.DBus.Properties', 'PropertiesChanged', '/org/mpris/MediaPlayer2', null,
                Gio.DBusSignalFlags.NONE, (c, sender, p, i, sig, params) => {
                    let v;
                    try { v = unpackVariant(params); } catch (e) { return; }
                    if (!v || v[0] !== 'org.mpris.MediaPlayer2.Player') return;
                    let M = this._mp;
                    if (!M) return;
                    let hit = null;
                    for (let n in M.players) if (M.players[n].owner === sender) hit = n;
                    if (!hit) { this._mprisScan(); return; }
                    let e = M.players[hit], ch = v[1] || {};
                    Object.assign(e.props, ch);
                    if (ch.PlaybackStatus === 'Playing') e.seen = Date.now();
                    if (Array.isArray(v[2]) && v[2].length) this._mprisFetch(hit);
                    this._mprisChoose();
                    if (ch.Metadata || ch.PlaybackStatus) this._refresh('music');
                }));
        } catch (e) { global.logError('M3 Island: music watch: ' + e); }
        this._mprisScan();
    }

    // Find every player on the bus (and drop ones that are gone)
    _mprisScan() {
        if (this._mpScanBusy || this._destroyed) return;
        this._mpScanBusy = true;
        Gio.DBus.session.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'ListNames', null, new GLib.VariantType('(as)'),
            Gio.DBusCallFlags.NONE, 3000, null, (c, res) => {
                this._mpScanBusy = false;
                let names = [];
                try { names = c.call_finish(res).deep_unpack()[0].filter(n => n.startsWith('org.mpris.MediaPlayer2.')); } catch (e) { return; }
                let M = this._mp;
                if (!M || this._destroyed) return;
                let seen = names.join(', ');
                if (seen !== this._mpLogged) { this._mpLogged = seen; global.log('M3 Island: music players on the bus: ' + (seen || 'none')); }
                for (let n in M.players) if (names.indexOf(n) < 0) this._mprisRemove(n);
                for (let n of names) { if (M.players[n]) this._mprisFetch(n); else this._mprisAdd(n, null); }
            });
    }

    _mprisAdd(name, owner) {
        let M = this._mp;
        if (!M || M.players[name] || this._destroyed) return;
        let entry = M.players[name] = { props: {}, owner: owner, seen: 0 };
        if (!owner) {
            Gio.DBus.session.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'GetNameOwner', new GLib.Variant('(s)', [name]),
                new GLib.VariantType('(s)'), Gio.DBusCallFlags.NONE, 3000, null, (c, res) => {
                    try { entry.owner = c.call_finish(res).deep_unpack()[0]; } catch (e) {}
                });
        }
        this._mprisFetch(name);
    }

    _mprisFetch(name) {
        let M = this._mp, entry = M && M.players[name];
        if (!entry || entry.busy) return;
        entry.busy = true;
        Gio.DBus.session.call(name, '/org/mpris/MediaPlayer2', 'org.freedesktop.DBus.Properties', 'GetAll',
            new GLib.Variant('(s)', ['org.mpris.MediaPlayer2.Player']), null, Gio.DBusCallFlags.NONE, 3000, null, (c, res) => {
                entry.busy = false;
                if (this._destroyed || !this._mp || this._mp.players[name] !== entry) return;
                let props = null;
                try { props = unpackVariant(c.call_finish(res))[0]; } catch (e) {
                    if (!entry.warned) { entry.warned = true; global.log('M3 Island: could not read ' + name + ': ' + e); }
                    return;
                }
                if (!props || typeof props !== 'object') return;
                let before = JSON.stringify([entry.props.PlaybackStatus, (entry.props.Metadata || {})['xesam:title'], (entry.props.Metadata || {})['mpris:artUrl']]);
                entry.props = props;
                if (props.PlaybackStatus === 'Playing' && !entry.seen) entry.seen = Date.now();
                let after = JSON.stringify([props.PlaybackStatus, (props.Metadata || {})['xesam:title'], (props.Metadata || {})['mpris:artUrl']]);
                let cur = this._mp.cur;
                this._mprisChoose();
                if (before !== after || cur !== this._mp.cur) this._refresh('music');
            });
    }

    _mprisRemove(name) {
        let M = this._mp;
        if (!M || !M.players[name]) return;
        delete M.players[name];
        if (M.cur === name) M.cur = null;
        this._mprisChoose();
        this._refresh('music');
    }

    // Prefer whatever is playing (most recent first), then a paused song, then what we already showed
    _mprisChoose() {
        let M = this._mp, best = null, bs = -1;
        if (!M) return;
        for (let n in M.players) {
            let p = M.players[n].props || {};
            let md = p.Metadata || {};
            let s = (p.PlaybackStatus === 'Playing' ? 4e13 : 0) + (p.PlaybackStatus === 'Paused' && md['xesam:title'] ? 2e13 : 0) +
                (md['xesam:title'] ? 1e12 : 0) + (n === M.cur ? 1e13 : 0) + (M.players[n].seen || 0);
            if (s > bs) { bs = s; best = n; }
        }
        M.cur = best;
    }

    _mprisInfo() {
        let M = this._mp;
        let e = M && M.cur && M.players[M.cur];
        if (!e) return null;
        let md = e.props.Metadata || {};
        let st = e.props.PlaybackStatus || 'Stopped';
        if (!md['xesam:title'] || st === 'Stopped') return null;
        let art = md['mpris:artUrl'] || null;
        if (art && /product_logo|\/icons?\/|\/pixmaps\/|\.svg$|\.ico$/i.test(art)) art = null;   // a browser's logo isn't a cover
        let app = M.cur.replace('org.mpris.MediaPlayer2.', '').split('.')[0];
        let artist = md['xesam:artist'];
        return { title: String(md['xesam:title']), artist: Array.isArray(artist) ? artist.join(', ') : String(artist || ''),
                 art: art, status: st, len: Number(md['mpris:length']) || 0, id: md['mpris:trackid'] || null, app: app.charAt(0).toUpperCase() + app.slice(1) };
    }

    _mprisCall(method, args) {
        let M = this._mp;
        if (!M || !M.cur) return;
        let name = M.cur;
        try {
            Gio.DBus.session.call(name, '/org/mpris/MediaPlayer2', 'org.mpris.MediaPlayer2.Player', method, args || null, null,
                Gio.DBusCallFlags.NONE, 2000, null, (c, res) => {
                    try { c.call_finish(res); } catch (e) {}
                    this._debounce('music', 200, () => this._mprisFetch(name));
                });
        } catch (x) {}
    }

    _mprisSeek(frac) {
        let info = this._mprisInfo();
        if (!info || !info.id || !(info.len > 0)) return;
        this._mprisCall('SetPosition', new GLib.Variant('(ox)', [String(info.id), Math.round(Math.max(0, Math.min(1, frac)) * info.len)]));
    }

    _mprisPosition(cb) {
        let M = this._mp;
        if (!M || !M.cur) { cb(null); return; }
        try {
            Gio.DBus.session.call(M.cur, '/org/mpris/MediaPlayer2', 'org.freedesktop.DBus.Properties', 'Get',
                new GLib.Variant('(ss)', ['org.mpris.MediaPlayer2.Player', 'Position']), null, Gio.DBusCallFlags.NONE, 800, null, (c, res) => {
                    let v = null;
                    try { v = Number(unpackVariant(c.call_finish(res))[0]); } catch (e) {}
                    cb(v === null || isNaN(v) ? null : v);
                });
        } catch (e) { cb(null); }
    }

    // Covers: local files as they are, web covers fetched once into the cache
    _mprisArt(url, cb) {
        if (!url) { cb(null); return; }
        if (url.startsWith('file://')) { try { cb(GLib.filename_from_uri(url)[0]); } catch (e) { cb(null); } return; }
        if (!/^https?:\/\//.test(url)) { cb(null); return; }
        let dir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'm3-island', 'art']);
        let path = GLib.build_filenamev([dir, 'art-' + GLib.compute_checksum_for_string(GLib.ChecksumType.SHA1, url, -1) + '.img']);
        if (GLib.file_test(path, GLib.FileTest.EXISTS)) { cb(path); return; }
        try {
            Gio.File.new_for_uri(url).load_contents_async(null, (f, res) => {
                try {
                    let [ok, bytes] = f.load_contents_finish(res);
                    if (this._destroyed || !ok || !bytes || !bytes.length || bytes.length > 8 * 1024 * 1024) { cb(null); return; }
                    GLib.mkdir_with_parents(dir, 0o700);
                    GLib.file_set_contents(path, bytes);
                    this._artKeep = (this._artKeep || []).filter(p => p !== path).concat([path]);
                    while (this._artKeep.length > 6) { try { Gio.File.new_for_path(this._artKeep.shift()).delete(null); } catch (e) {} }
                    cb(path);
                } catch (e) { cb(null); }
            });
        } catch (e) { cb(null); }
    }

    // ---------- the Gemini desklet's timer (read-only; the desklet rewrites its settings file on every change) ----------
    _gemStart() {
        // the desklet's settings folder (its id is @local when installed by hand, or the author's name from Cinnamon Spices)
        let spices = GLib.build_filenamev([GLib.get_user_config_dir(), 'cinnamon', 'spices']);
        let gdirs = ['m3-gemini@Lil-Dumb-Redneck', 'm3-gemini@local'].map(id => GLib.build_filenamev([spices, id]));
        this._gem = { tmr: null, dir: gdirs.find(d => GLib.file_test(d, GLib.FileTest.IS_DIR)) || gdirs[1] };
        try {
            this._gemMon = Gio.File.new_for_path(this._gem.dir).monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._connect(this._gemMon, 'changed', () => this._debounce('gem', 300, () => this._gemRead()));
        } catch (e) { this._gemMon = null; }
        this._gemRead();
    }

    _gemRead() {
        let G = this._gem;
        if (!G) return;
        let best = null, now = Date.now();
        try {
            if (GLib.file_test(G.dir, GLib.FileTest.IS_DIR)) {
                let en = Gio.File.new_for_path(G.dir).enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null), f, guard = 0;
                while (guard++ < 50 && (f = en.next_file(null)) !== null) {
                    if (!/\.json$/.test(f.get_name())) continue;
                    let txt = this._read(GLib.build_filenamev([G.dir, f.get_name()]));
                    if (!txt || txt.indexOf('"timer"') < 0) continue;
                    let o; try { o = JSON.parse(txt); } catch (e) { continue; }
                    let t = o && o.timer && o.timer.value;
                    if (!t || typeof t !== 'object') continue;
                    let tm = { end: Number(t.end) || 0, left: Number(t.left) || 0, paused: !!t.paused, label: String(t.label || '').slice(0, 40) };
                    if (tm.paused ? tm.left > 0 : tm.end > now) best = tm;
                }
                en.close(null);
            }
        } catch (e) {}
        let had = !!G.tmr;
        G.tmr = best;
        this._refresh(had !== !!best ? 'pages' : 'timer');
    }

    _gemLeft() {
        let t = this._gem && this._gem.tmr;
        return !t ? 0 : t.paused ? t.left : t.end - Date.now();
    }

    // ---------- slide away when a window touches it ----------
    // Hide over full-screen apps (unless allowed), and optionally slide away from windows that touch it
    _dodge() {
        let dodge = this._g('dodge') === true, fsHide = this._g('fullscreen') !== true;
        let want = false;
        let m = Main.layoutManager.primaryMonitor;
        if (m && (dodge || fsHide)) {
            let x = this.actor.x, w = this.actor.width, y = this._topY(), h = this.barH || 32;
            let ws = (global.workspace_manager || global.screen).get_active_workspace();
            let monIndex = m.index !== undefined ? m.index : Main.layoutManager.primaryIndex;
            for (let a of global.get_window_actors()) {
                let win = a.meta_window;
                if (!win || win.minimized || win.get_monitor() !== monIndex || !win.located_on_workspace(ws)) continue;
                let t = win.get_window_type();
                if (t !== Meta.WindowType.NORMAL && t !== Meta.WindowType.DIALOG && t !== Meta.WindowType.MODAL_DIALOG && t !== Meta.WindowType.UTILITY) continue;
                let fs = false;
                try { fs = win.is_fullscreen() || win.get_maximized() === Meta.MaximizeFlags.BOTH; } catch (e) {}
                if (fs && fsHide) { want = true; break; }
                if (dodge && !this._open) {
                    let fr = win.get_frame_rect();
                    if (fr.x < x + w && fr.x + fr.width > x && fr.y < y + h && fr.y + fr.height > y) { want = true; break; }
                }
            }
        }
        this._setHidden(want);
    }

    _setHidden(hide) {
        if (this._hidden === hide) return;
        // if hiding keeps flipping on and off (a window fighting with it), stay put for a while
        let now = Date.now();
        this._flips = (this._flips || []).filter(t => now - t < 3000);
        if (this._quietUntil && now < this._quietUntil && hide) return;
        this._flips.push(now);
        if (this._flips.length > 6) { this._quietUntil = now + 10000; this._flips = []; if (hide) return; }
        this._hidden = hide;
        let r = this.actor;
        r.remove_transition('translation-y');
        if (hide) this._closeIt(true);
        // a notch slides straight up and back down with no bounce, so it never pulls away from the top edge
        let notch = this._g('shape') === 'notch';
        r.ease({ translation_y: hide ? -(this.barH + this._sc(30)) : 0, duration: hide ? 220 : (notch ? 260 : 320),
                 mode: hide ? Clutter.AnimationMode.EASE_IN_QUAD : (notch ? Clutter.AnimationMode.EASE_OUT_CUBIC : Clutter.AnimationMode.EASE_OUT_BACK) });
    }

    // ---------- settings ----------
    _onSetting(k) {
        if (this._destroyed || !this.root) return;
        if (k === 'fullscreen') { this._addChrome(); this._place(); return; }
        if (k === 'time-format') { this._clockRefW(); this._clock(); this._chipUpdate(); this._refresh(null); return; }
        if (k.startsWith('page-')) { this._refresh('pages'); return; }
        if (k === 'weather-location' || k === 'weather-unit') { if (this._wx) this._wx.loc = null; this._wxRefresh(true); return; }
        if (k === 'show-chip') { this._chipUpdate(); return; }
        if (k === 'dodge') { this._dodge(); return; }
        if (k === 'slot-left' || k === 'slot-right') { this._buildSlots(); }
        this._debounce('restyle', 30, () => { this._style(); this._place(); });
    }

    // ---------- watchers ----------
    _startWatchers() {
        this._busSubs = [];
        this._timers = [];
        let every = (ms, fn) => this._timers.push(GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            if (this._destroyed) return GLib.SOURCE_REMOVE;
            try { fn(); } catch (e) { global.logError('M3 Island: ' + e); }
            return GLib.SOURCE_CONTINUE;
        }));
        // the clock wakes just after each minute starts
        let clk = () => {
            this._clkId = 0;
            if (this._destroyed) return GLib.SOURCE_REMOVE;
            this._clock();
            this._clkId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 61 - GLib.DateTime.new_now_local().get_second(), clk);
            return GLib.SOURCE_REMOVE;
        };
        this._clkId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 61 - GLib.DateTime.new_now_local().get_second(), clk);
        if (this._iface) {
            this._connect(this._iface, 'changed::clock-use-24h', () => this._clock());
            this._connect(this._iface, 'changed::gtk-theme', () => this._debounce('accent', 200, () => this._accentCheck()));
        }
        every(1000, () => this._tick());
        let sel = null;
        try { sel = global.display.get_selection(); } catch (e) { sel = null; }
        if (sel && Meta.SelectionType) {
            this._connect(sel, 'owner-changed', (s, type) => {
                if (type === Meta.SelectionType.SELECTION_CLIPBOARD) this._debounce('clip', 120, () => this._clipPoll());
            });
            this._clipPoll();
        } else every(2000, () => this._clipPoll());
        // camera / VPN are only shown on the open sensors page, so they're only checked while it's showing
        every(3000, () => { if (this._open && this._key === 'sensors') this._privPoll(); });
        every(500, () => this._dodge());
        this._connect(Main.layoutManager, 'monitors-changed', () => this._place());

        // notifications: ask Cinnamon to hand them over after their pop-up, like the panel's notification applet
        try {
            this._connect(Main.messageTray, 'notify-applet-update', (mt, n) => this._onNotification(n));
            imports.ui.messageTray.extensionsHandlingNotifications++;
            this._notifReg = true;
        } catch (e) { global.logError('M3 Island: notifications: ' + e); }

        this._privStart();
        this._privPoll();
        this._mprisStart();
        this._gemStart();
    }

    destroy() {
        if (this._destroyed) return;
        if (this._shotFinish) { try { this._shotFinish(null); } catch (e) {} }   // let go of an area selection
        this._ringStop(true);
        this._calModal(false);
        this._destroyed = true;
        if (this._notifReg) { try { imports.ui.messageTray.extensionsHandlingNotifications--; } catch (e) {} }
        for (let k in this._deb) if (this._deb[k]) { try { GLib.source_remove(this._deb[k]); } catch (e) {} }
        for (let id of this._timers || []) { try { GLib.source_remove(id); } catch (e) {} }
        if (this._clkId) { try { GLib.source_remove(this._clkId); } catch (e) {} }
        if (this._dingId) { try { GLib.source_remove(this._dingId); } catch (e) {} }
        this._mailWatch(false);
        if (this._swipeTimer) { try { GLib.source_remove(this._swipeTimer); } catch (e) {} }
        if (this._tl) { try { this._tl.stop(); } catch (e) {} this._tl = null; }
        for (let [o, id] of this._sigs) { try { o.disconnect(id); } catch (e) {} }
        for (let n of this._notifs) { try { if (n.ref && n.ref._m3islWatch) { n.ref.disconnect(n.ref._m3islWatch); n.ref._m3islWatch = 0; } } catch (e) {} }
        for (let id of this._busSubs || []) { try { Gio.DBus.session.signal_unsubscribe(id); } catch (e) {} }
        this._mp = null;
        try { if (this._gemMon) this._gemMon.cancel(); } catch (e) {}
        try { if (this._subProc) this._subProc.force_exit(); } catch (e) {}
        try { this._settings.finalize(); } catch (e) {}
        try { this.actor.remove_all_transitions(); this.root.remove_all_transitions(); this.bell.remove_all_transitions(); } catch (e) {}
        try { Main.layoutManager.removeChrome(this.actor); } catch (e) {}
        try { this.actor.destroy(); } catch (e) {}
    }

    // ---------- wavy track, the same drawing as M3 Music's (played wave, ripples on the rest, thumb, end dot) ----------
    _squiggle(playing) {
        let sc = (n) => this._sc(n), c = this._c;
        let o = { amp: sc(4), wl: sc(30), stroke: Math.max(3, sc(4)), gap: sc(5), ripple: 0.75, decay: sc(90) };
        let a = new St.DrawingArea({ reactive: true });
        a.x_expand = true;
        a.height = sc(20);
        a.y_align = Clutter.ActorAlign.CENTER;
        let q = { track: a, p: 0, amp: 0, phase: 0, playing: playing, base: null, timer: 0, last: 0 };
        q.set = (f) => { q.p = Math.max(0, Math.min(1, Number(f) || 0)); q.base = null; a.queue_repaint(); };
        // the player reports its position once a second; frames in between are interpolated
        q.sync = (us, len) => { q.base = { us: us, len: len, t: GLib.get_monotonic_time() }; a.queue_repaint(); };
        q.setPlaying = (on) => { q.playing = on; q.kick(); };
        a.connect('repaint', (area) => {
            let cr = area.get_context();
            try {
                let [W, H] = area.get_surface_size();
                if (q.base && q.base.len > 0) {
                    let us = q.base.us + (q.playing ? GLib.get_monotonic_time() - q.base.t : 0);
                    q.p = Math.max(0, Math.min(1, us / q.base.len));
                }
                let cy = H / 2, st = o.stroke, x = q.p * W;
                let acc = c.accRgb;
                let rgba = (col, al) => cr.setSourceRGBA(col[0] / 255, col[1] / 255, col[2] / 255, al);
                cr.setLineCap(Cairo.LineCap.ROUND);
                cr.setLineJoin(Cairo.LineJoin.ROUND);
                cr.setLineWidth(st);
                // played: a wave (fades in at the start so the cap looks clean)
                let end = Math.max(st / 2, x - o.gap);
                if (end > st / 2) {
                    rgba(acc, 1);
                    cr.moveTo(st / 2, cy);
                    for (let px = st / 2; px <= end; px += 2) {
                        let env = Math.min(1, px / 12);
                        cr.lineTo(px, cy + Math.sin(px / o.wl * 2 * Math.PI + q.phase) * q.amp * env);
                    }
                    cr.stroke();
                }
                // unplayed: small ripples spreading out from the playhead, fading with distance
                let rs = Math.min(W - st / 2, x + o.gap), re = W - st / 2;
                if (rs < re - 1) {
                    let ra = q.amp * o.ripple, rwl = o.wl * 0.55;
                    rgba(acc, 0.28);
                    cr.moveTo(rs, cy);
                    for (let px = rs; px <= re; px += 2) {
                        let dx = px - rs, fall = Math.exp(-dx / o.decay), grow = Math.min(1, dx / 4);
                        let y = ra > 0.02 && fall > 0.01 ? Math.sin((px - x) / rwl * 2 * Math.PI + q.phase * 1.6) * ra * fall * grow : 0;
                        cr.lineTo(px, cy + y);
                    }
                    cr.stroke();
                }
                // the end dot and the upright thumb
                rgba(acc, 1);
                cr.arc(W - st / 2, cy, st / 2, 0, 2 * Math.PI); cr.fill();
                let th = H * 0.8, r = 2;
                let tx = Math.max(0, Math.min(W - 4, x - 2)), ty = cy - th / 2;
                cr.newSubPath();
                cr.arc(tx + 4 - r, ty + r, r, -Math.PI / 2, 0); cr.arc(tx + 4 - r, ty + th - r, r, 0, Math.PI / 2);
                cr.arc(tx + r, ty + th - r, r, Math.PI / 2, Math.PI); cr.arc(tx + r, ty + r, r, Math.PI, Math.PI * 1.5);
                cr.closePath(); cr.fill();
            } catch (e) {}
            cr.$dispose();
        });
        // animate while playing (and while the wave flattens out after a pause), then stop
        q.kick = () => {
            if (q.timer) return;
            q.last = GLib.get_monotonic_time();
            q.timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 33, () => {
                if (this._destroyed || !this._open) { q.timer = 0; return GLib.SOURCE_REMOVE; }
                let now = GLib.get_monotonic_time(), dt = (now - q.last) / 1000;
                q.last = now;
                let target = q.playing ? o.amp : 0;
                q.amp += (target - q.amp) * Math.min(1, dt / 160);
                if (q.playing) q.phase -= dt / 1000 * 2 * Math.PI * 0.9;
                a.queue_repaint();
                if (!q.playing && Math.abs(q.amp) < 0.05) { q.amp = 0; q.timer = 0; return GLib.SOURCE_REMOVE; }
                return GLib.SOURCE_CONTINUE;
            });
        };
        a.connect('destroy', () => { if (q.timer) { GLib.source_remove(q.timer); q.timer = 0; } });
        q.kick();   // eases the wave up from flat (or just draws it flat when paused)
        return q;
    }

    // ---------- weather (the dock's when it's running, otherwise Open-Meteo directly) ----------
    _wxInfo(code, isDay) {
        let T = (text, day, night) => ({ text: text, icons: isDay ? day : (night || day) });
        if (code === 0) return T('Clear', ['weather-clear-symbolic'], ['weather-clear-night-symbolic', 'weather-clear-symbolic']);
        if (code === 1) return T('Mainly clear', ['weather-few-clouds-symbolic'], ['weather-few-clouds-night-symbolic', 'weather-few-clouds-symbolic']);
        if (code === 2) return T('Partly cloudy', ['weather-few-clouds-symbolic'], ['weather-few-clouds-night-symbolic', 'weather-few-clouds-symbolic']);
        if (code === 3) return T('Overcast', ['weather-overcast-symbolic']);
        if (code === 45 || code === 48) return T('Fog', ['weather-fog-symbolic', 'weather-overcast-symbolic']);
        if (code >= 51 && code <= 57) return T('Drizzle', ['weather-showers-scattered-symbolic', 'weather-showers-symbolic']);
        if (code >= 61 && code <= 67) return T(code === 61 ? 'Light rain' : code === 65 ? 'Heavy rain' : 'Rain', ['weather-showers-symbolic']);
        if (code >= 71 && code <= 77) return T(code === 71 ? 'Light snow' : code === 75 ? 'Heavy snow' : 'Snow', ['weather-snow-symbolic']);
        if (code >= 80 && code <= 82) return T('Rain showers', ['weather-showers-symbolic']);
        if (code === 85 || code === 86) return T('Snow showers', ['weather-snow-symbolic']);
        if (code >= 95) return T('Thunderstorm', ['weather-storm-symbolic', 'weather-showers-symbolic']);
        return T('—', ['weather-overcast-symbolic']);
    }

    _http(url, cb) {
        let parse = (ok, out) => { if (!ok || !out) return null; try { return JSON.parse(out); } catch (e) { return null; } };
        this._run(['curl', '-sL', '--max-time', '15', '-A', 'm3-island', url], (ok, out) => {
            if (this._destroyed) return;
            let j = parse(ok, out);
            if (j) { cb(j); return; }
            this._run(['wget', '-qO-', '-T', '15', url], (ok2, out2) => { if (!this._destroyed) cb(parse(ok2, out2)); });
        });
    }

    _wxData() {
        let d = this._dock();
        if (d && d._wx && d._wx.data) return d._wx.data;   // the dock already keeps it fresh
        return this._wx && this._wx.data;
    }

    _wxUnitF() {
        let u = this._g('weather-unit');
        if (u === 'f') return true;
        if (u === 'c') return false;
        return (GLib.get_language_names()[0] || '').indexOf('_US') >= 0;
    }

    _wxRefresh(force) {
        if (this._destroyed || this._g('page-weather') === false) return;
        let d = this._dock();
        if (d && d._wx && d._wx.data) return;
        this._wx = this._wx || { data: null, at: 0, busy: false, err: null, locKey: null, loc: null };
        let W = this._wx;
        if (W.busy || (!force && W.data && Date.now() - W.at < 20 * 60000)) return;
        W.busy = true;
        let fetch = (loc) => {
            if (!loc) { W.busy = false; W.err = 'Could not work out your location'; this._refresh('weather'); return; }
            W.loc = loc;
            let f = this._wxUnitF();
            let url = 'https://api.open-meteo.com/v1/forecast?latitude=' + loc.lat + '&longitude=' + loc.lon +
                '&current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,weather_code,wind_speed_10m' +
                '&daily=weather_code,temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=4' +
                '&temperature_unit=' + (f ? 'fahrenheit' : 'celsius') + '&wind_speed_unit=' + (f ? 'mph' : 'kmh');
            this._http(url, (j) => {
                W.busy = false;
                if (j && j.current && j.daily) { W.data = { cur: j.current, daily: j.daily, loc: loc, unit: f ? 'f' : 'c' }; W.at = Date.now(); W.err = null; }
                else W.err = 'No weather data (offline?)';
                this._refresh('weather');
            });
        };
        let place = String(this._g('weather-location') || '').trim();
        if (W.loc && W.locKey === place) { fetch(W.loc); return; }
        W.locKey = place;
        if (place) {
            this._http('https://geocoding-api.open-meteo.com/v1/search?count=1&language=en&format=json&name=' + encodeURIComponent(place.split(',')[0]), (j) => {
                let r = j && Array.isArray(j.results) && j.results[0];
                fetch(r ? { name: [r.name, r.admin1, r.country].filter(x => x).join(', '), lat: r.latitude, lon: r.longitude } : null);
            });
        } else {
            this._http('https://ipapi.co/json/', (j) => {
                if (j && typeof j.latitude === 'number') { fetch({ name: [j.city, j.region].filter(x => x).join(', '), lat: j.latitude, lon: j.longitude }); return; }
                this._http('https://ipwho.is/', (k) => fetch(k && typeof k.latitude === 'number' ? { name: [k.city, k.region].filter(x => x).join(', '), lat: k.latitude, lon: k.longitude } : null));
            });
        }
    }

    _pWeather() {
        let sc = (n) => this._sc(n), c = this._c;
        let d = this._wxData();
        if (!d) {
            this._wxRefresh(false);
            let e = this._lbl(this._wx && this._wx.err ? this._wx.err : 'Loading the weather…', 13, c.faint);
            e.x_align = Clutter.ActorAlign.CENTER; e.y_align = Clutter.ActorAlign.CENTER;
            return e;
        }
        let tu = '°';
        let cur = d.cur, daily = d.daily;
        let info = this._wxInfo(cur.weather_code, cur.is_day === 1);
        let page = this._row(16);
        // now: big icon + temperature
        let now = this._col(0);
        now.y_align = Clutter.ActorAlign.CENTER;
        let top = this._row(8);
        let ic = new St.Icon({ gicon: new Gio.ThemedIcon({ names: info.icons }), icon_size: sc(40) });
        ic.style = 'color: ' + c.fg + ';';
        top.add_child(ic);
        top.add_child(this._lbl(Math.round(cur.temperature_2m) + tu, 38, c.fg, true));
        now.add_child(top);
        now.add_child(this._lbl(info.text, 13, c.fg, true));
        now.add_child(this._lbl(d.loc && d.loc.name ? d.loc.name : '', 11, c.faint));
        let wind = d.unit === 'f' ? ' mph' : ' km/h';
        let extra = [];
        if (typeof cur.apparent_temperature === 'number') extra.push('Feels ' + Math.round(cur.apparent_temperature) + tu);
        if (typeof cur.relative_humidity_2m === 'number') extra.push(Math.round(cur.relative_humidity_2m) + '%');
        if (typeof cur.wind_speed_10m === 'number') extra.push(Math.round(cur.wind_speed_10m) + wind);
        now.add_child(this._lbl(extra.join('  ·  '), 11, c.faint));
        now.x_expand = true;
        page.add_child(now);
        // the next days
        let days = this._row(6);
        days.y_align = Clutter.ActorAlign.CENTER;
        let n = Math.min(4, (daily.time || []).length);
        for (let i = 0; i < n; i++) {
            let col = this._card(null, null, 14, sc(6) + 'px ' + sc(6) + 'px');
            col.style += ' spacing: ' + sc(2) + 'px; min-width: ' + sc(44) + 'px;';
            let dt = new Date(String(daily.time[i]) + 'T12:00:00');
            let name = i === 0 ? 'Today' : dt.toLocaleDateString(undefined, { weekday: 'short' });
            let di = this._wxInfo(daily.weather_code[i], true);
            let l1 = this._lbl(name, 10, c.faint); l1.x_align = Clutter.ActorAlign.CENTER;
            let ii = new St.Icon({ gicon: new Gio.ThemedIcon({ names: di.icons }), icon_size: sc(18) });
            ii.style = 'color: ' + c.fg + ';'; ii.x_align = Clutter.ActorAlign.CENTER;
            let l2 = this._lbl(Math.round(daily.temperature_2m_max[i]) + '°', 12, c.fg, true); l2.x_align = Clutter.ActorAlign.CENTER;
            let l3 = this._lbl(Math.round(daily.temperature_2m_min[i]) + '°', 11, c.faint); l3.x_align = Clutter.ActorAlign.CENTER;
            for (let x of [l1, ii, l2, l3]) col.add_child(x);
            days.add_child(col);
        }
        page.add_child(days);
        return page;
    }

    // ---------- timer + alarm (the island's own; they ring until you dismiss them) ----------
    _clkLoad() {
        let t = this._g('timer-state'), a = this._g('alarm-state');
        let num = (v, d) => (typeof v === 'number' && isFinite(v)) ? v : d;
        t = t && typeof t === 'object' ? t : {};
        a = a && typeof a === 'object' ? a : {};
        this._tm = { dur: Math.max(1000, num(t.dur, 5 * 60000)), end: num(t.end, 0), left: num(t.left, 0), state: ['idle', 'run', 'pause'].indexOf(t.state) >= 0 ? t.state : 'idle' };
        if (this._tm.state === 'run' && this._tm.end <= Date.now()) this._tm.state = 'idle';   // ran out while Cinnamon was off
        this._al = { h: Math.max(0, Math.min(23, num(a.h, 7))), m: Math.max(0, Math.min(59, num(a.m, 0))), on: !!a.on, daily: !!a.daily,
                     next: num(a.next, 0), snooze: num(a.snooze, 0) };
        if (this._al.on && !this._al.next) this._alSchedule();
    }

    _clkSave() {
        try { this._settings.setValue('timer-state', Object.assign({}, this._tm)); } catch (e) {}
        try { this._settings.setValue('alarm-state', Object.assign({}, this._al)); } catch (e) {}
        this._chipUpdate();
    }

    _tmLeft() {
        let t = this._tm;
        return t.state === 'run' ? t.end - Date.now() : t.state === 'pause' ? t.left : t.dur;
    }

    _tmStart() {
        let t = this._tm;
        if (t.state === 'run') { t.left = Math.max(0, t.end - Date.now()); t.state = 'pause'; }
        else { t.end = Date.now() + (t.state === 'pause' ? t.left : t.dur); t.state = 'run'; }
        this._clkSave(); this._refresh('clock');
    }

    _tmReset() { this._tm.state = 'idle'; this._clkSave(); this._refresh('clock'); }

    _tmAdd(ms) {
        let t = this._tm;
        if (t.state === 'run') t.end += ms;
        else if (t.state === 'pause') t.left = Math.max(1000, t.left + ms);
        else t.dur = Math.max(60000, Math.min(24 * 3600000, t.dur + ms));
        this._clkSave(); this._refresh('clock');
    }

    _alSchedule() {
        let a = this._al, n = new Date();
        let d = new Date(n.getFullYear(), n.getMonth(), n.getDate(), a.h, a.m, 0, 0);
        if (d.getTime() <= n.getTime() + 500) d.setDate(d.getDate() + 1);
        a.next = d.getTime();
    }

    _alToggle() {
        let a = this._al;
        a.on = !a.on; a.snooze = 0;
        if (a.on) this._alSchedule();
        this._clkSave(); this._refresh('clock');
    }

    _alShift(dh, dm) {
        let a = this._al;
        let t = ((a.h * 60 + a.m + dh * 60 + dm) % 1440 + 1440) % 1440;
        a.h = Math.floor(t / 60); a.m = t % 60;
        if (!a.on) a.on = true;   // adjusting the time means you want it
        a.snooze = 0;
        this._alSchedule();
        this._clkSave(); this._refresh('clock');
    }

    _alText(h, m) {
        if (this._use24()) return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
        return (h % 12 || 12) + ':' + (m < 10 ? '0' : '') + m + (h < 12 ? ' AM' : ' PM');
    }

    // Once a second: has anything gone off?
    _clkTick() {
        if (!this._tm || this._ringing) { this._chipUpdate(); return; }
        let now = Date.now();
        if (this._tm.state === 'run' && this._tm.end <= now) {
            this._tm.state = 'idle';
            this._clkSave();
            this._ring('timer');
        } else if (this._al.on && ((this._al.snooze && this._al.snooze <= now) || (!this._al.snooze && this._al.next && this._al.next <= now))) {
            let snoozed = !!this._al.snooze;
            this._al.snooze = 0;
            if (this._al.daily) { if (!snoozed) this._alSchedule(); }   // tomorrow, same time
            else { this._al.on = false; this._al.next = 0; }            // a one-off is done
            this._clkSave();
            this._ring('alarm');
        }
        this._chipUpdate();
        if (this._open && this._live && this._live.clock) this._live.clock();
    }

    _pClock() {
        let sc = (n) => this._sc(n), c = this._c;
        let page = this._row(10);
        let small = (txt, fn, on) => {
            let b = this._btn(this._lbl(txt, 12, on ? (c.light ? '#ffffff' : '#1c1b1f') : c.fg, true), fn);
            b.style = 'padding: ' + sc(4) + 'px ' + sc(10) + 'px; background-color: ' + (on ? c.acc : 'rgba(127, 127, 127, 0.18)') + ';';
            return b;
        };
        // timer
        let t = this._tm;
        let tc = this._card(null, null, 20, sc(8) + 'px ' + sc(10) + 'px');
        tc.x_expand = true;
        tc.style += ' spacing: ' + sc(6) + 'px;';
        let th = this._row(6);
        th.add_child(this._drawn('timer', 16));
        th.add_child(this._lbl(t.state === 'run' ? 'Timer · running' : t.state === 'pause' ? 'Timer · paused' : 'Timer', 11, c.faint));
        tc.add_child(th);
        let big = this._lbl(this._fmt(Math.ceil(this._tmLeft() / 1000)), 30, c.fg, true);
        big.x_align = Clutter.ActorAlign.CENTER;
        tc.add_child(big);
        let r1 = this._row(4); r1.x_align = Clutter.ActorAlign.CENTER;
        for (let [l, ms] of [['+1m', 60000], ['+5m', 300000], ['+10m', 600000]]) r1.add_child(small(l, () => this._tmAdd(ms)));
        tc.add_child(r1);
        let r2 = this._row(4); r2.x_align = Clutter.ActorAlign.CENTER;
        r2.add_child(small(t.state === 'run' ? 'Pause' : t.state === 'pause' ? 'Resume' : 'Start', () => this._tmStart(), true));
        if (t.state !== 'idle') r2.add_child(small('Reset', () => this._tmReset()));
        else r2.add_child(small('−1m', () => this._tmAdd(-60000)));
        tc.add_child(r2);
        page.add_child(tc);
        // alarm
        let a = this._al;
        let ac = this._card(null, null, 20, sc(8) + 'px ' + sc(10) + 'px');
        ac.x_expand = true;
        ac.style += ' spacing: ' + sc(6) + 'px;';
        let ah = this._row(6);
        ah.add_child(this._icon('alarm-symbolic', 14));
        ah.add_child(this._lbl(a.on ? (a.snooze ? 'Alarm · snoozed' : 'Alarm · on') : 'Alarm · off', 11, a.on ? c.acc : c.faint));
        ac.add_child(ah);
        let tr = this._row(2); tr.x_align = Clutter.ActorAlign.CENTER;
        let arrow = (name, fn) => this._btn(this._icon(name, 14), fn, 3);
        let hcol = this._col(0); hcol.add_child(arrow('pan-up-symbolic', () => this._alShift(1, 0))); hcol.add_child(arrow('pan-down-symbolic', () => this._alShift(-1, 0)));
        let mcol = this._col(0); mcol.add_child(arrow('pan-up-symbolic', () => this._alShift(0, 5))); mcol.add_child(arrow('pan-down-symbolic', () => this._alShift(0, -5)));
        tr.add_child(hcol);
        tr.add_child(this._lbl(this._alText(a.h, a.m), 26, a.on ? c.fg : c.dim, true));
        tr.add_child(mcol);
        ac.add_child(tr);
        let r3 = this._row(4); r3.x_align = Clutter.ActorAlign.CENTER;
        r3.add_child(small(a.on ? 'On' : 'Off', () => this._alToggle(), a.on));
        r3.add_child(small(a.daily ? 'Every day' : 'Once', () => { a.daily = !a.daily; this._clkSave(); this._refresh('clock'); }));
        ac.add_child(r3);
        page.add_child(ac);
        this._live.clock = () => { big.text = this._fmt(Math.ceil(this._tmLeft() / 1000)); };
        return page;
    }

    // The little chip beside the closed island: timer countdown, or the alarm time
    _chipUpdate() {
        if (!this.chip || !this._tm) return;
        let sc = (n) => this._sc(n);
        let t = this._tm, a = this._al, txt = null, icon = 'timer';
        if (this._ringing) { txt = this._ringing === 'timer' ? 'Time’s up' : 'Alarm'; icon = this._ringing === 'timer' ? 'timer' : 'alarm'; }
        else if (t.state !== 'idle') { txt = this._fmt(Math.ceil(this._tmLeft() / 1000)); icon = t.state === 'pause' ? 'pause' : 'timer'; }
        else if (a.on) {
            let at = a.snooze ? new Date(a.snooze) : new Date(a.next || 0);
            txt = this._alText(at.getHours(), at.getMinutes());
            icon = 'alarm';
        }
        let show = txt !== null && this._g('show-chip') !== false;
        if (this.chipLbl.text !== (txt || '')) this.chipLbl.text = txt || '';
        if (this.chipIc._name !== icon) { this.chipIc._name = icon; this.chipIc.queue_repaint(); }
        if (this.chip.visible !== show) {
            this.chip.visible = show;
            this.chipPad.visible = show;
            if (show && typeof this.chip.ease === 'function') {
                this.chip.opacity = 0; this.chip.scale_x = 0.6; this.chip.scale_y = 0.6;
                this.chip.set_pivot_point(0, 0.5);
                this.chip.ease({ opacity: 255, scale_x: 1, scale_y: 1, duration: 320, mode: Clutter.AnimationMode.EASE_OUT_BACK });
            }
            this._debounce('chipplace', 20, () => this._place());
        }
        this.chipPad.width = show ? this.chip.width + sc(8) : 0;
    }

    _chipStyle() {
        let sc = (n) => this._sc(n);
        let h = this.barH - sc(8);                     // slimmer than the island, centred on its row
        let top = Math.round((this.barH - h) / 2);
        this.chip.style = 'background-color: #ff5a5f; border-radius: ' + Math.floor(h / 2) + 'px; padding: 0 ' + sc(11) + 'px 0 ' + sc(8) +
            'px; height: ' + h + 'px; margin-left: ' + sc(8) + 'px; margin-top: ' + top + 'px; spacing: ' + sc(5) + 'px;';
        this.chipLbl.style = 'font-size: ' + (14.5 * (Number(this._g('scale')) || 1)).toFixed(1) + 'px; font-weight: bold; color: #2b0709;';
        this.chipIc.set_size(sc(16), sc(16));
        this.chipIc.queue_repaint();
    }

    // ---------- ringing: a loud loop + a card in the middle of the screen until you dismiss it ----------
    _ring(kind) {
        if (this._destroyed) return;
        this._ringStop(true);
        this._ringing = kind;
        let sc = (n) => this._sc(n), c = this._c;
        let m = Main.layoutManager.primaryMonitor;
        let box = new St.BoxLayout({ vertical: true, reactive: true });
        box.style = 'background-color: ' + c.bg + '; border-radius: ' + sc(32) + 'px; padding: ' + sc(26) + 'px ' + sc(34) + 'px; spacing: ' + sc(10) +
            'px; box-shadow: 0 12px 48px rgba(0, 0, 0, 0.55); min-width: ' + sc(320) + 'px;';
        let ic = kind === 'timer' ? this._drawn('timer', 56) : this._icon('alarm-symbolic', 56);
        ic.x_align = Clutter.ActorAlign.CENTER;
        box.add_child(ic);
        let title = this._lbl(kind === 'timer' ? 'Time’s up' : 'Alarm', 28, c.fg, true);
        title.x_align = Clutter.ActorAlign.CENTER;
        box.add_child(title);
        let sub = this._lbl(kind === 'timer' ? 'Your ' + this._fmt(this._tm.dur / 1000) + ' timer has finished'
            : this._alText(new Date().getHours(), new Date().getMinutes()), 14, c.dim);
        sub.x_align = Clutter.ActorAlign.CENTER;
        box.add_child(sub);
        let row = this._row(10);
        row.x_align = Clutter.ActorAlign.CENTER;
        row.style += ' margin-top: ' + sc(8) + 'px;';
        let big = (txt, fn, main) => {
            let b = this._btn(this._lbl(txt, 15, main ? (c.light ? '#ffffff' : '#1c1b1f') : c.fg, true), fn);
            b.style = 'padding: ' + sc(10) + 'px ' + sc(22) + 'px; background-color: ' + (main ? c.acc : 'rgba(127, 127, 127, 0.22)') + ';';
            return b;
        };
        if (kind === 'timer') row.add_child(big('+1 min', () => { this._ringStop(); this._tm.dur = 60000; this._tmStart(); }));
        else row.add_child(big('Snooze 5 min', () => { this._ringStop(); this._al.on = true; this._al.snooze = Date.now() + 5 * 60000; this._clkSave(); }));
        row.add_child(big('Dismiss', () => this._ringStop(), true));
        box.add_child(row);
        Main.layoutManager.addChrome(box, { affectsStruts: false, visibleInFullscreen: true });
        let [, w] = box.get_preferred_width(-1), [, h] = box.get_preferred_height(w);
        box.set_position(Math.round(m.x + (m.width - w) / 2), Math.round(m.y + (m.height - h) / 2));
        box.set_pivot_point(0.5, 0.5);
        box.opacity = 0; box.scale_x = 0.85; box.scale_y = 0.85;
        box.ease({ opacity: 255, scale_x: 1, scale_y: 1, duration: 300, mode: Clutter.AnimationMode.EASE_OUT_BACK });
        this._ringBox = box;
        // shake the card gently every couple of seconds so it's hard to miss
        this._ringShake = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2000, () => {
            if (!this._ringBox || this._destroyed) { this._ringShake = 0; return GLib.SOURCE_REMOVE; }
            let seq = [-10, 9, -6, 4, 0], i = 0, b = this._ringBox;
            let step = () => { if (this._ringBox !== b || i >= seq.length) return; b.ease({ translation_x: seq[i++], duration: 60, mode: Clutter.AnimationMode.EASE_IN_OUT_SINE, onComplete: step }); };
            step();
            return GLib.SOURCE_CONTINUE;
        });
        this._ringStarted = Date.now();
        this._ringPlay();
        this._chipUpdate();
    }

    // Loop the sound until dismissed (gives up after 30 minutes so a forgotten alarm can't play all night)
    _ringPlay() {
        if (!this._ringing || this._destroyed || Date.now() - this._ringStarted > 30 * 60000) { if (this._ringing && !this._destroyed) this._ringStop(); return; }
        let file = GLib.build_filenamev([meta.path, 'sounds', 'alarm.wav']);
        let argv = GLib.find_program_in_path('paplay') ? ['paplay', file] : GLib.find_program_in_path('pw-play') ? ['pw-play', file] : ['aplay', '-q', file];
        try {
            let p = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
            this._ringProc = p;
            p.wait_async(null, () => { if (this._ringProc === p) { this._ringProc = null; this._ringPlay(); } });
        } catch (e) {
            global.logError('M3 Island: alarm sound: ' + e);
            this._ringTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2000, () => { this._ringTimer = 0; this._ringPlay(); return GLib.SOURCE_REMOVE; });
        }
    }

    _ringStop(quiet) {
        this._ringing = null;
        if (this._ringProc) { let p = this._ringProc; this._ringProc = null; try { p.force_exit(); } catch (e) {} }
        if (this._ringTimer) { GLib.source_remove(this._ringTimer); this._ringTimer = 0; }
        if (this._ringShake) { GLib.source_remove(this._ringShake); this._ringShake = 0; }
        let b = this._ringBox;
        this._ringBox = null;
        if (b) {
            if (quiet || this._destroyed) { try { Main.layoutManager.removeChrome(b); b.destroy(); } catch (e) {} }
            else b.ease({ opacity: 0, scale_x: 0.9, scale_y: 0.9, duration: 180, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                          onComplete: () => { try { Main.layoutManager.removeChrome(b); b.destroy(); } catch (e) {} } });
        }
        if (!this._destroyed) { this._chipUpdate(); this._refresh('clock'); }
    }

    // ---------- drawn icons (24-unit grid, current text colour; the privacy ones in colour when in use) ----------
    _paint(area, name) {
        let cr = area.get_context();
        try {
            let [w] = area.get_surface_size();
            let pv = /^priv-/.test(name) ? name.slice(5) : null;
            let on = pv && this._priv[pv], off = pv === 'mic' && this._priv.muted;
            let col = area._col || (off ? parseColor(PRIV_OFF) : on ? parseColor(PRIV_COL[pv]) : (this._c ? this._c.fgRgb : [255, 255, 255]));
            cr.setSourceRGBA(col[0] / 255, col[1] / 255, col[2] / 255, 1);
            cr.scale(w / 24, w / 24);
            cr.setLineCap(Cairo.LineCap.ROUND);
            cr.setLineJoin(Cairo.LineJoin.ROUND);
            let rr = (x0, y0, x1, y1, r) => {
                cr.newSubPath();
                cr.arc(x1 - r, y0 + r, r, -Math.PI / 2, 0);
                cr.arc(x1 - r, y1 - r, r, 0, Math.PI / 2);
                cr.arc(x0 + r, y1 - r, r, Math.PI / 2, Math.PI);
                cr.arc(x0 + r, y0 + r, r, Math.PI, Math.PI * 1.5);
                cr.closePath();
            };
            let cut = (fn) => { cr.save(); cr.setOperator(Cairo.Operator.CLEAR); fn(); cr.restore(); };
            if (name === 'mail') {
                cr.pushGroup();
                rr(2.5, 5, 21.5, 19, 2.6); cr.fill();
                cut(() => { cr.setLineWidth(1.9); cr.moveTo(4.6, 7.4); cr.lineTo(12, 12.6); cr.lineTo(19.4, 7.4); cr.stroke(); });
                cr.popGroupToSource(); cr.paint();
            } else if (name === 'bell') {
                cr.newPath();
                cr.moveTo(12, 3.2);
                cr.curveTo(8.2, 3.2, 6.2, 6.1, 6.2, 9.6);
                cr.lineTo(6.2, 14.2); cr.lineTo(4.4, 16.4);
                cr.curveTo(4.0, 16.9, 4.3, 17.6, 5.0, 17.6);
                cr.lineTo(19.0, 17.6);
                cr.curveTo(19.7, 17.6, 20.0, 16.9, 19.6, 16.4);
                cr.lineTo(17.8, 14.2); cr.lineTo(17.8, 9.6);
                cr.curveTo(17.8, 6.1, 15.8, 3.2, 12, 3.2);
                cr.closePath(); cr.fill();
                cr.newSubPath(); cr.arc(12, 19.4, 2.2, 0, Math.PI); cr.fill();
                cr.newSubPath(); cr.arc(12, 3.1, 1.3, 0, 2 * Math.PI); cr.fill();
            } else if (name === 'timer') {          // stopwatch
                cr.setLineWidth(2.2);
                cr.newSubPath(); cr.arc(12, 13.5, 7.6, 0, 2 * Math.PI); cr.stroke();
                rr(9.8, 2, 14.2, 4, 0.8); cr.fill();
                cr.moveTo(12, 4); cr.lineTo(12, 6); cr.stroke();
                cr.moveTo(18.2, 6.4); cr.lineTo(19.6, 5); cr.stroke();
                cr.moveTo(12, 13.5); cr.lineTo(12, 9.2); cr.stroke();
                cr.newSubPath(); cr.arc(12, 13.5, 1.5, 0, 2 * Math.PI); cr.fill();
            } else if (name === 'alarm') {          // alarm clock
                cr.setLineWidth(2.2);
                cr.newSubPath(); cr.arc(12, 13, 7.6, 0, 2 * Math.PI); cr.stroke();
                cr.moveTo(12, 13); cr.lineTo(12, 9); cr.moveTo(12, 13); cr.lineTo(15, 14.6); cr.stroke();
                cr.setLineWidth(2.4);
                cr.newSubPath(); cr.arc(5.2, 5.6, 2.8, Math.PI * 1.05, Math.PI * 1.75); cr.stroke();
                cr.newSubPath(); cr.arc(18.8, 5.6, 2.8, Math.PI * 1.25, Math.PI * 1.95); cr.stroke();
                cr.moveTo(7.2, 19.6); cr.lineTo(6, 21.4); cr.moveTo(16.8, 19.6); cr.lineTo(18, 21.4); cr.stroke();
            } else if (name === 'pause') {
                rr(6.5, 5, 10.5, 19, 1.4); cr.fill();
                rr(13.5, 5, 17.5, 19, 1.4); cr.fill();
            } else if (name === 'monitors') {      // three screens grouped: two behind, one in front
                let scr = (x0, y0, x1, y1) => {
                    cr.pushGroup();
                    rr(x0, y0, x1, y1, 1.4); cr.fill();
                    cut(() => { rr(x0 + 1.5, y0 + 1.5, x1 - 1.5, y1 - 1.5, 0.5); cr.fill(); });
                    cr.popGroupToSource(); cr.paint();
                    cr.setSourceRGBA(col[0] / 255, col[1] / 255, col[2] / 255, 1);
                };
                scr(1, 3.5, 11, 11);
                scr(13, 3.5, 23, 11);
                cut(() => { rr(4.6, 7.4, 19.4, 18.6, 2); cr.fill(); });   // a gap around the front screen
                scr(6, 8.8, 18, 17.2);
                rr(10.6, 17.2, 13.4, 19.6, 0.3); cr.fill();
                rr(8.2, 19.4, 15.8, 21, 0.8); cr.fill();
            } else if (name === 'monitor') {
                cr.pushGroup();
                rr(2.5, 4, 21.5, 16.5, 2.2); cr.fill();
                cut(() => { rr(4.6, 6.1, 19.4, 14.4, 0.8); cr.fill(); });
                cr.popGroupToSource(); cr.paint();
                cr.setSourceRGBA(col[0] / 255, col[1] / 255, col[2] / 255, 1);
                rr(10.5, 16.5, 13.5, 19.5, 0.3); cr.fill();
                rr(7.5, 19, 16.5, 21, 1); cr.fill();
            } else if (name === 'select') {
                cr.setLineWidth(2);
                cr.setDash([2.6, 2.4], 0);
                rr(3, 3, 17, 15, 1.6); cr.stroke();
                cr.setDash([], 0);
                cr.setLineWidth(2.2);
                cr.moveTo(18, 14); cr.lineTo(18, 22); cr.moveTo(14, 18); cr.lineTo(22, 18); cr.stroke();
            } else if (name === 'osk') {
                cr.pushGroup();
                rr(1.8, 5.2, 22.2, 18.8, 2.8); cr.fill();
                cut(() => {
                    for (let i = 0; i < 6; i++) { rr(4 + i * 3.1, 8, 5.9 + i * 3.1, 9.7, 0.5); cr.fill(); }
                    for (let i = 0; i < 5; i++) { rr(5.6 + i * 3.1, 11.2, 7.5 + i * 3.1, 13, 0.5); cr.fill(); }
                    rr(7, 14.5, 17, 16.4, 0.6); cr.fill();
                });
                cr.popGroupToSource(); cr.paint();
            } else if (pv) {   // mic / camera / VPN: in colour when in use, struck through when not
                let vpnY = 0;
                cr.pushGroup();
                if (pv === 'mic') {
                    rr(9, 2.6, 15, 14, 3); cr.fill();
                    cr.setLineWidth(2); cr.newPath(); cr.arc(12, 10.6, 6.3, 0, Math.PI); cr.stroke();
                    cr.moveTo(12, 16.9); cr.lineTo(12, 21); cr.stroke();
                } else if (pv === 'cam') {
                    rr(2.6, 6.6, 15.4, 17.4, 2.4); cr.fill();
                    cr.newPath(); cr.moveTo(16.8, 10.8); cr.lineTo(21.4, 7.8); cr.lineTo(21.4, 16.2); cr.lineTo(16.8, 13.2); cr.closePath(); cr.fill();
                } else {
                    let [aw, ah] = area.get_surface_size();
                    let cy = (ah / (aw / 24)) / 2;
                    cr.selectFontFace('Sans', Cairo.FontSlant.NORMAL, Cairo.FontWeight.BOLD);
                    cr.setFontSize(10);
                    let e = cr.textExtents('VPN');
                    cr.moveTo(12 - e.width / 2 - e.xBearing, cy - e.yBearing - e.height / 2);
                    cr.showText('VPN');
                    vpnY = cy;
                }
                if (!on || off) {
                    let [x0, y0, x1, y1] = pv === 'vpn' ? [3.2, vpnY - 6.4, 20.8, vpnY + 6.4] : [4.6, 3.8, 20, 19.2];
                    let k = pv === 'vpn' ? 20 / 28 : 1;
                    cut(() => { cr.setLineWidth(5 * k); cr.moveTo(x0, y0); cr.lineTo(x1, y1); cr.stroke(); });
                    cr.setLineWidth(2.1 * k); cr.moveTo(x0, y0); cr.lineTo(x1, y1); cr.stroke();
                }
                cr.popGroupToSource(); cr.paint();
            }
        } catch (e) {
            global.logError('M3 Island: icon ' + name + ': ' + e);
        }
        cr.$dispose();
    }
}

function init(metadata) {
    meta = metadata;
}

// Crash guard. A JavaScript error can't take Cinnamon down, but a crash inside Cinnamon itself can, and if that
// happens while the island is starting, every login would crash again. So: a small marker file is written when the
// island starts and removed once it has run for a minute (or is turned off normally). If Cinnamon has gone down
// within that first minute twice in a row, the island doesn't start the next time and says so instead.
let guardTimer = 0;

function guardPath() {
    return GLib.build_filenamev([GLib.get_user_cache_dir(), 'm3-island', 'starting']);
}

function guardRead() {
    try {
        let [ok, b] = GLib.file_get_contents(guardPath());
        if (ok) return JSON.parse(imports.byteArray.toString(b)) || {};
    } catch (e) {}
    return null;
}

function guardWrite(o) {
    try {
        GLib.mkdir_with_parents(GLib.path_get_dirname(guardPath()), 0o700);
        GLib.file_set_contents(guardPath(), JSON.stringify(o));
    } catch (e) {}
}

function guardClear() {
    if (guardTimer) { try { GLib.source_remove(guardTimer); } catch (e) {} guardTimer = 0; }
    try { Gio.File.new_for_path(guardPath()).delete(null); } catch (e) {}
}

function enable() {
    if (island) return;
    let last = guardRead();
    let crashes = last ? (Number(last.crashes) || 0) + 1 : 0;   // the marker is still there: the last start never finished
    if (crashes >= 2) {
        guardClear();   // so turning it off and on again gives it a fresh try
        global.logError('M3 Island: Cinnamon stopped twice while the island was starting, so it was not started this time');
        try {
            Main.notify('M3 Island was paused', 'Cinnamon stopped twice while the island was starting, so it was left off this time to keep your desktop safe. ' +
                'Restart Cinnamon (or turn the island off and on in Extensions) to try again.');
        } catch (e) {}
        return;
    }
    guardWrite({ crashes: crashes, at: Date.now() });
    try { island = new M3Island(); } catch (e) { global.logError('M3 Island: could not start: ' + e); island = null; }
    guardTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {   // a minute up and running: all good
        guardTimer = 0;
        guardClear();
        return GLib.SOURCE_REMOVE;
    });
}

function disable() {
    guardClear();
    if (island) { island.destroy(); island = null; }
}
