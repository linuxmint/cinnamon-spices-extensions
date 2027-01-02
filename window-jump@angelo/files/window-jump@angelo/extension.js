const Clutter = imports.gi.Clutter;
const GLib = imports.gi.GLib;
const Meta = imports.gi.Meta;
const Settings = imports.ui.settings;

let ext = null;
let UUID = null;

class WindowJump {
    constructor(uuid) {
        this.settings = new Settings.ExtensionSettings(this, uuid);
        this.settings.bind("animazione", "animazione");
        this.settings.bind("velocita", "durata");
        this.settings.bind("direzione", "direzione");
        this.settings.bind("rimbalzo", "rimbalzo");
        this.running = null;
        this.order = this._stack();
        this.signal = global.display.connect("restacked", () => this._onRestacked());
        // Dopo una minimizzazione o un cambio di area di lavoro l'ordine va riletto,
        // altrimenti l'animazione parte quando non deve o salta il primo clic
        let refresh = () => {
            this._finish();
            this.order = this._stack();
        };
        this.minimizeSignal = global.window_manager.connect("minimize", refresh);
        this.workspaceSignal = global.workspace_manager.connect("active-workspace-changed", refresh);
        // Se si afferra una finestra a metà animazione, ci si fa subito da parte
        this.grabSignal = global.display.connect("grab-op-begin", () => {
            if (this.running && this.running.animating) this._finish();
        });
    }

    _stack() {
        let workspace = global.workspace_manager.get_active_workspace();
        let windows = global.get_window_actors()
            .map(a => a.meta_window)
            .filter(w => w && !w.minimized && w.located_on_workspace(workspace) &&
                (w.window_type === Meta.WindowType.NORMAL || w.window_type === Meta.WindowType.DIALOG));
        return global.display.sort_windows_by_stacking(windows);
    }

    _overlap(a, b) {
        let r = a.get_frame_rect(), s = b.get_frame_rect();
        return r.x < s.x + s.width && s.x < r.x + r.width &&
               r.y < s.y + s.height && s.y < r.y + r.height;
    }

    _onRestacked() {
        let old = this.order;
        this.order = this._stack();
        let top = this.order[this.order.length - 1];
        if (this.running) {
            // Cinnamon ha rimesso le finestre nel suo ordine: si ripristina il nostro
            if (top === this.running.window) {
                this._arrange(this.running);
                return;
            }
            this._finish();
        }
        if (!top) return;
        let index = old.indexOf(top);
        if (index < 0) return;

        // Finestre che coprivano quella cliccata, più quelle appoggiate sopra di loro
        let covers = [];
        for (let w of old.slice(index + 1)) {
            if (!this.order.includes(w)) continue;
            let hits = this._overlap(w, top);
            if (hits || covers.some(c => this._overlap(w, c.window)))
                covers.push({ window: w, hits: hits });
        }
        if (covers.some(c => c.hits)) this._start(top, covers);
    }

    _start(window, covers) {
        let actor = window.get_compositor_private();
        if (!actor) return;

        let run = { window: window, items: [], timers: new Set() };
        this.running = run;

        // Subito, nello stesso istante del clic: altrimenti si vede per un fotogramma
        // la finestra già davanti
        this._prepare(run, actor, covers);
    }

    // Timer che viene annullato da _finish()
    _later(run, ms, callback) {
        let id = 0;
        let fire = () => {
            run.timers.delete(id);
            if (this.running === run) callback();
            return GLib.SOURCE_REMOVE;
        };
        id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, fire);
        run.timers.add(id);
    }

    // Rimette subito le finestre nell'ordine di prima del clic. Si muovono quelle vere:
    // con le copie (Clutter.Clone) mancavano i pezzi coperti da altre finestre
    _prepare(run, actor, covers) {
        let group = global.window_group;
        if (actor.get_parent() !== group) {
            this._finish();
            return;
        }

        let add = (window, source, hits) => {
            let [pivotX, pivotY] = source.get_pivot_point();
            let item = {
                actor: source, hits: hits, rect: window.get_frame_rect(),
                pivotX: pivotX, pivotY: pivotY
            };
            item.destroyId = source.connect("destroy", () => {
                item.actor = null;
                this._finish();
            });
            source.set_pivot_point(0.5, 0.5);
            run.items.push(item);
        };

        add(run.window, actor, false);
        for (let cover of covers) {
            let source = cover.window.get_compositor_private();
            if (source && source.get_parent() === group) add(cover.window, source, cover.hits);
        }
        if (!run.items.some(i => i.hits)) {
            this._finish();
            return;
        }
        this._arrange(run);
        this._waitRelease(run);
    }

    // Prima dello scambio le finestre coprenti stanno sopra quella cliccata, dopo sotto
    _arrange(run) {
        let items = run.items.filter(i => i.actor);
        if (items.length < 2) return;
        let [front, ...covers] = items;
        if (run.swapped) {
            global.window_group.set_child_above_sibling(front.actor, covers[covers.length - 1].actor);
            return;
        }
        for (let i = 1; i < items.length; i++)
            global.window_group.set_child_above_sibling(items[i].actor, items[i - 1].actor);
    }

    // Riporta l'ordine vero delle finestre
    _restoreStack() {
        let group = global.window_group;
        // Tutte le finestre, anche le tavolozze degli strumenti: altrimenti finiscono sotto
        let windows = global.get_window_actors()
            .filter(a => a.get_parent() === group)
            .map(a => a.meta_window);
        let actors = global.display.sort_windows_by_stacking(windows)
            .map(w => w.get_compositor_private());
        for (let i = 1; i < actors.length; i++)
            group.set_child_above_sibling(actors[i], actors[i - 1]);
    }

    // Aspetta il rilascio del mouse: se si trascina qualcosa, niente animazione
    _waitRelease(run) {
        let before = run.window.get_frame_rect();
        let [startX, startY] = global.get_pointer();
        let check = () => {
            let [px, py, mods] = global.get_pointer();
            let pressed = mods & Clutter.ModifierType.BUTTON1_MASK;
            let now = run.window.get_frame_rect();
            let changed = Math.abs(now.x - before.x) > 8 || Math.abs(now.y - before.y) > 8 ||
                Math.abs(now.width - before.width) > 8 || Math.abs(now.height - before.height) > 8;
            let dragged = pressed && (Math.abs(px - startX) > 12 || Math.abs(py - startY) > 12);
            if (changed || dragged) this._finish();
            else if (pressed) this._later(run, 20, check);
            else this._animate(run);
        };
        check();
    }

    // Direzione più corta per togliere il rettangolo "a" da sopra tutti quelli in "others"
    _shortest(a, others) {
        let max = f => Math.max(...others.map(f));
        let ways = [
            { x: -1, y: 0, distance: max(b => a.x + a.width - b.x) },
            { x: 1, y: 0, distance: max(b => b.x + b.width - a.x) },
            { x: 0, y: -1, distance: max(b => a.y + a.height - b.y) },
            { x: 0, y: 1, distance: max(b => b.y + b.height - a.y) }
        ];
        if (this.direzione === "orizzontale") ways = ways.slice(0, 2);
        else if (this.direzione === "verticale") ways = ways.slice(2);
        return ways.reduce((best, w) => w.distance < best.distance ? w : best);
    }

    // Calcola di quanto si deve spostare ogni finestra perché non si tocchino più
    _plan(run) {
        let [front, ...rest] = run.items;
        let covers = rest.filter(i => i.hits);
        let size = Math.max(...[front, ...covers].map(i => Math.max(i.rect.width, i.rect.height)));
        let margin = 30 + Math.round(size * 0.06);
        for (let item of run.items) Object.assign(item, { dx: 0, dy: 0, angle: 0 });

        let move = (item, way, distance, sign) => {
            item.dx = way.x * distance * sign;
            item.dy = way.y * distance * sign;
            item.angle = 3 * sign * (way.x || way.y);
        };

        if (this.animazione === "spinta") {
            // La finestra cliccata resta ferma e butta da parte le altre
            for (let c of covers) {
                let way = this._shortest(c.rect, [front.rect]);
                move(c, way, way.distance + margin, 1);
            }
            return;
        }

        let way = this._shortest(front.rect, covers.map(c => c.rect));
        let total = way.distance + margin;
        if (this.animazione === "sfila") {
            // Le altre restano ferme, quella cliccata esce tutta e rientra sopra
            move(front, way, total, 1);
        } else {
            // "scansa": si allontanano in direzioni opposte
            let half = Math.ceil(total / 2);
            move(front, way, half, 1);
            for (let c of covers) move(c, way, half, -1);
        }
    }

    _animate(run) {
        // Solo ora, che il mouse è rilasciato e la finestra non è stata trascinata, si
        // toglie l'eventuale gelatina rimasta: prima si rovinerebbe Wobbly Jelly Windows
        let front = run.items[0].actor;
        let wobbly = front && front.get_effect("wobbly-compiz-effect");
        if (wobbly) wobbly.destroy();
        run.animating = true;

        this._plan(run);
        let out = Math.round(this.durata * 0.5);
        let back = this.durata - out;
        // Il rimbalzo solo in uscita: al rientro farebbe tremare le finestre
        let outMode = this.rimbalzo ? Clutter.AnimationMode.EASE_OUT_BACK
                                    : Clutter.AnimationMode.EASE_OUT_CUBIC;

        // Sicurezza, se la fine dell'animazione non venisse segnalata
        this._later(run, this.durata * 5 + 1000, () => this._finish());

        this._move(run, out, outMode, i => [i.dx, i.dy, i.angle], () => {
            // Ora non si toccano: si può scambiare chi sta sopra senza attraversamenti
            run.swapped = true;
            this._arrange(run);
            this._move(run, back, Clutter.AnimationMode.EASE_IN_OUT_CUBIC,
                () => [0, 0, 0], () => this._finish());
        });
    }

    // Muove le finestre e chiama "done" quando l'animazione è davvero finita: Cinnamon
    // può accelerarla o rallentarla, quindi un timer non andrebbe a tempo
    _move(run, duration, mode, target, done) {
        let leader = run.items.find(i => i.dx || i.dy);
        this._arrange(run);
        let called = false;
        // La guida va per ultima: con le animazioni disattivate onComplete arriva
        // subito, e le altre finestre devono essere già state mosse
        for (let i of [...run.items.filter(i => i !== leader), leader]) {
            let [x, y, angle] = target(i);
            let props = { translation_x: x, translation_y: y, rotation_angle_z: angle, duration: duration, mode: mode };
            if (i === leader) {
                props.onComplete = () => {
                    if (called || this.running !== run) return;
                    called = true;
                    done();
                };
            }
            i.actor.ease(props);
        }
    }

    _finish() {
        let run = this.running;
        if (!run) return;
        this.running = null;
        for (let id of run.timers) GLib.source_remove(id);
        run.timers.clear();
        for (let item of run.items) {
            let actor = item.actor;
            if (!actor) continue;
            actor.disconnect(item.destroyId);
            for (let name of ["translation-x", "translation-y", "rotation-angle-z"])
                actor.remove_transition(name);
            actor.translation_x = 0;
            actor.translation_y = 0;
            actor.rotation_angle_z = 0;
            actor.set_pivot_point(item.pivotX, item.pivotY);
        }
        if (run.items.length) this._restoreStack();
    }

    destroy() {
        global.display.disconnect(this.signal);
        global.display.disconnect(this.grabSignal);
        global.window_manager.disconnect(this.minimizeSignal);
        global.workspace_manager.disconnect(this.workspaceSignal);
        this._finish();
        this.settings.finalize();
    }
}

function init(metadata) {
    UUID = metadata.uuid;
}

function enable() {
    ext = new WindowJump(UUID);
}

function disable() {
    if (ext) ext.destroy();
    ext = null;
}
