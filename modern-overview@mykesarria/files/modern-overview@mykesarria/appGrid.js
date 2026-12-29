"use strict";
// appGrid.js - Scrollable application grid for the Cinnamon Overview.
// Rows are built lazily around the viewport. The catalog (appCatalog.js),
// icons (appIcons.js), launching (appActions.js), matching (appSearch.js) and
// the shared context menu (appContextMenu.js) live in their own modules.
const Clutter = imports.gi.Clutter;
const GLib = imports.gi.GLib;
const Gtk = imports.gi.Gtk;
const Pango = imports.gi.Pango;
const St = imports.gi.St;
const Cinnamon = imports.gi.Cinnamon;
const Main = imports.ui.main;
const Mainloop = imports.mainloop;
const Meta = imports.gi.Meta;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const AppSearch = Extension.appSearch;
const AppIcons = Extension.appIcons;
const AppActions = Extension.appActions;
const AppCatalog = Extension.appCatalog;
const AppContextMenu = Extension.appContextMenu;
const Theme = Extension.theme;
const Lifecycle = Extension.lifecycle;
const _ = Extension.constants.translate;
const ICON_SIZE = 64;
const CELL_GAP = 14;
const CELL_WIDTH = 112;
const ROW_GAP = 12;
// Padding, spacing and the two lines of a name (see .cmo-app-content).
const GRID_ROW_MIN_HEIGHT = ICON_SIZE + 10 + 6 + 8 + 36;
const GRID_OVERSCAN_ROWS = 1;
// While the grid is idle and still, rows up to this many pages around the
// viewport are mounted one per low-priority idle, so a later scroll finds them
// ready instead of building icons inside its frames. Rows inside that window
// (the viewport plus this many pages on each side) stay mounted; rows outside
// it are released, so a scroll back within a page never rebuilds icons and a
// 600-app catalog stays bounded by the screen size.
const GRID_PREFETCH_PAGES = 1;
const GRID_PREFETCH_QUIET_MS = 150;
// One prefetch step stops after this long; the row continues in the next idle.
const GRID_PREFETCH_STEP_MS = 5;
// Showing the grid maps every actor of its mounted rows at once, about 700 for
// 123 applications. That is 1.5 ms, unless an accessibility client (a screen
// reader, some desktop applications) is running: Cinnamon then announces each
// one over D-Bus and the same step takes 26 ms. Rows are therefore revealed
// within this much time per frame, the visible ones first. Without such a
// client they all still appear in the first frame; the slowest computer has
// the whole grid after GRID_REVEAL_MAX_FRAMES frames.
const GRID_REVEAL_FRAME_MS = 4;
const GRID_REVEAL_MAX_FRAMES = 5;
const MIN_COLS = 1;
const MAX_COLS = 20;
var AppGrid = class AppGrid {
    constructor(onNavigateToSearch = null, onAppsChanged = null, _workspaceDrag) {
        this._workspaceDrag = _workspaceDrag;
        // `actor` reserves the row's height; its buttons live in `box`, which is
        // hidden (parked) while the grid is, see _revealRows().
        this._gridRows = [];
        this._populatedRowIndexes = new Set();
        this._initialViewportPending = false;
        this._filteredEntries = [];
        this._rowHeight = GRID_ROW_MIN_HEIGHT;
        this._rowGap = ROW_GAP;
        this._edgeInset = 0;
        this._availableWidth = 0;
        this._cellWidth = CELL_WIDTH;
        this._iconSize = ICON_SIZE;
        this._columnGap = CELL_GAP;
        this._viewportIdleId = 0;
        this._initialPaintId = 0;
        this._revealLaterId = 0;
        this._revealIdleId = 0;
        this._revealRowsPerFrame = 1;
        this._prefetchId = 0;
        this._lastViewportScrollMs = 0;
        this._visibleRowRange = [0, -1];
        this._viewportAdjustment = null;
        this._viewportSignalIds = [];
        this._unwatchCatalog = null;
        // Rows _populateRow may still build in this pass (warmStep spreads a page).
        this._catalogStale = false;
        this._rowBudget = Infinity;
        // Monotonic time at which _populateRow may leave a row partly built.
        this._rowDeadlineMs = Infinity;
        this._labelHeight = 0;
        this._onAppsChanged = onAppsChanged;
        try {
            this._init(onNavigateToSearch);
        }
        catch (error) {
            this.destroy();
            throw error;
        }
    }
    _init(onNavigateToSearch) {
        this.actor = new St.Widget({
            clip_to_allocation: true,
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true
        });
        this._scrollView = new St.ScrollView({
            x_fill: true,
            y_fill: true,
            x_expand: true,
            y_expand: true
        });
        this._scrollView.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC);
        this.actor.add_actor(this._scrollView);
        Theme.bindScrollBar(this._scrollView, 'gridScroll');
        this._rowsBox = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_expand: false,
            style_class: 'cmo-grid-rows'
        });
        this._scrollView.add_actor(this._rowsBox);
        this.actor.connect('notify::height', () => this._queueViewportUpdate());
        this.actor.connect('notify::mapped', () => {
            if (!this.actor.mapped) {
                this._cancelInitialPaint();
                this._parkRows();
                return;
            }
            this._revealRowsPerFrame = Math.ceil(this._populatedRowIndexes.size / GRID_REVEAL_MAX_FRAMES);
            this._startReveal();
            if (this._initialViewportPending && !this._initialPaintId) {
                // A low-priority idle can still run before the first visible paint.
                this._initialPaintId = global.stage.connect('after-paint', () => {
                    if (this.actor.opacity === 0)
                        return;
                    this._cancelInitialPaint();
                    this._initialViewportPending = false;
                    this._queueViewportUpdate();
                });
            }
        });
        this._rowsBox.connect('style-changed', () => {
            // A restart or a logout destroys the stage with the extension
            // still enabled: St drops the scroll bars, then restyles the rows.
            if (!this._scrollView.get_vscroll_bar())
                return;
            if (this._availableWidth)
                this.setAvailWidth(this._availableWidth);
            this._queueViewportUpdate();
        });
        this._allApps = [];
        this._buttons = [];
        this._ncols = 0;
        this._rowsBuilt = false;
        this._layoutDirty = true;
        this._destroyed = false;
        this._focusScrollIdleId = 0;
        this._onNavigateToSearch = typeof onNavigateToSearch === 'function'
            ? onNavigateToSearch
            : null;
        this._contextMenu = new AppContextMenu.AppContextMenuController();
        this._unwatchCatalog = AppCatalog.watchAppCatalog(() => {
            if (this._destroyed)
                return;
            // Installing software can announce several changes in a row. Walk
            // the menu tree when the grid needs it, not for each of them.
            if (this.actor.visible) {
                this._loadApps(true);
            }
            else {
                this._catalogStale = true;
                this._rowsBuilt = false;
                this._layoutDirty = true;
            }
            this._onAppsChanged?.();
        });
        this._loadApps(false);
    }
    setAvailWidth(width) {
        this._availableWidth = Math.max(1, width);
        const scale = Math.max(1, Number(global.ui_scale) || 1);
        const node = this._rowsBox.get_theme_node();
        const scrollNode = this._scrollView.get_theme_node();
        const scrollbarWidth = this._scrollView.get_vscroll_bar().get_preferred_width(-1)[1];
        const scrollInsets = scrollNode.get_padding(St.Side.LEFT) + scrollNode.get_padding(St.Side.RIGHT) +
            scrollNode.get_border_width(St.Side.LEFT) + scrollNode.get_border_width(St.Side.RIGHT);
        // Reserve the themed scrollbar even before St has decided to show it;
        // otherwise a nearly full row can be clipped when scrolling appears.
        const available = Math.max(1, width - scrollInsets - scrollbarWidth -
            node.get_padding(St.Side.LEFT) - node.get_padding(St.Side.RIGHT));
        const gap = Math.max(0, node.get_length('spacing'));
        // A label that has never been mapped can report a stale height (23 px
        // instead of 17 per line at 1x on Mint 27): measuring warm-built buttons as
        // the grid opened chose 8 columns, then 10 once mapped, rebuilding
        // the first page twice (254 ms). Keep the last mapped measurement.
        const label = this._getSampleButton()?.get_first_child()?.get_children()[1];
        if (label?.mapped)
            this._labelHeight = label.get_preferred_height(-1)[1] || 0;
        const labelHeight = this._labelHeight;
        const cellWidth = Math.min(available, Math.max(CELL_WIDTH * scale, labelHeight * 3));
        // Cinnamon.App/St.Icon sizes are logical pixels and scale themselves.
        const iconSize = Math.round(Math.max(16, Math.min(ICON_SIZE, cellWidth / scale * 0.57)));
        let columns = Math.floor((available + gap) / (cellWidth + gap));
        columns = Math.min(MAX_COLS, Math.max(MIN_COLS, columns));
        if (columns === this._ncols && cellWidth === this._cellWidth && gap === this._columnGap && iconSize === this._iconSize)
            return;
        this._cellWidth = cellWidth;
        this._iconSize = iconSize;
        this._columnGap = gap;
        this._ncols = columns;
        this._layoutDirty = true;
        // Do not create every icon while the user is opening Workspaces. Once
        // the grid has been shown at least once, a resize can rebuild it now.
        if (this._rowsBuilt)
            this._rebuildGrid();
    }
    prepare(includeOverscan = true) {
        if (this._destroyed)
            return false;
        if (!this._rowsBuilt || this._layoutDirty)
            this._rebuildGrid();
        else
            this._updateVisibleRows(includeOverscan);
        this._connectViewport();
        return this._buttons.length > 0;
    }
    // Build the grid's first page while it is hidden, one row per call, so
    // Overview can spread the work over idle callbacks. Returns whether a
    // row was built; the page is complete once it returns false.
    warmStep() {
        if (this._destroyed || this.actor.visible || this._ncols <= 0)
            return false;
        const rebuild = !this._rowsBuilt || this._layoutDirty;
        // A rebuild drops every row, also those with the index of a new one.
        const before = rebuild ? new Set() : new Set(this._populatedRowIndexes);
        this._rowBudget = 1;
        try {
            if (rebuild)
                this._rebuildGrid();
            else
                // The overscan too: an opening asks for it before its first paint.
                this._updateVisibleRows(true);
        }
        finally {
            this._rowBudget = Infinity;
        }
        let built = false;
        for (const index of this._populatedRowIndexes) {
            if (before.has(index))
                continue;
            built = true;
            const row = this._gridRows[index];
            for (let i = row?.start ?? 0; i < (row?.end ?? 0); i++)
                Theme.ensureStyles(this._buttons[i]);
        }
        return built;
    }
    suspend() {
        this._cancelInitialPaint();
        this._cancelPrefetch();
        this.actor.hide();
        this.closeContextMenu(false);
        if (this._viewportIdleId)
            Mainloop.source_remove(this._viewportIdleId);
        this._viewportIdleId = 0;
        this._initialViewportPending = false;
        if (this._focusScrollIdleId)
            Mainloop.source_remove(this._focusScrollIdleId);
        this._focusScrollIdleId = 0;
    }
    _loadApps(rebuildIfVisible) {
        let hadRows = this._rowsBuilt;
        this._catalogStale = false;
        this._allApps = AppCatalog.getAppCatalog(false);
        this._rowsBuilt = false;
        this._layoutDirty = true;
        if (this._ncols > 0 &&
            (rebuildIfVisible || hadRows) &&
            this.actor && this.actor.visible) {
            this._rebuildGrid();
        }
    }
    _destroyRows() {
        this._cancelPrefetch();
        if (this._viewportIdleId)
            Mainloop.source_remove(this._viewportIdleId);
        this._viewportIdleId = 0;
        if (this._focusScrollIdleId)
            Mainloop.source_remove(this._focusScrollIdleId);
        this._focusScrollIdleId = 0;
        this._edgeInset = 0;
        this.closeContextMenu(false);
        this._buttons = [];
        this._gridRows = [];
        this._populatedRowIndexes.clear();
        this._initialViewportPending = false;
        this._filteredEntries = [];
        let child = this._rowsBox.get_first_child();
        while (child) {
            let next = child.get_next_sibling();
            this._rowsBox.remove_actor(child);
            child.destroy();
            child = next;
        }
    }
    _rebuildGrid() {
        if (this._destroyed || this._ncols <= 0)
            return;
        const focused = global.stage.get_key_focus();
        const source = focused && this._contextMenu?._menu?.actor.contains(focused)
            ? this._contextMenu._sourceActor
            : focused;
        const focusedIndex = this._buttons.findIndex(button => button && button === source);
        const focusedApp = this._buttons[focusedIndex]?._overviewApp;
        const restoreFocus = focusedIndex >= 0 || !!(focused && this.actor.contains(focused));
        const scroll = this._viewportAdjustment?.value || 0;
        if (this._catalogStale) {
            this._catalogStale = false;
            this._allApps = AppCatalog.getAppCatalog(false);
        }
        this._destroyRows();
        this._rowsBuilt = true;
        this._layoutDirty = false;
        const filtered = this._allApps;
        if (filtered.length === 0) {
            let emptyState = new St.BoxLayout({
                vertical: true,
                x_align: Clutter.ActorAlign.CENTER,
                style_class: 'cmo-empty'
            });
            emptyState.add_actor(new St.Icon({
                icon_name: 'edit-find-symbolic',
                icon_size: 34
            }));
            const emptyLabel = new St.Label({
                text: _('No applications found'),
                x_expand: true,
                style_class: 'cmo-app-label'
            });
            Theme.bind(emptyLabel, 'appLabel');
            emptyLabel.clutter_text.set_line_wrap(true);
            emptyLabel.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
            emptyState.add_actor(emptyLabel);
            this._rowsBox.add_actor(emptyState);
            this._scrollToTop();
            if (restoreFocus)
                this._focusSearchEntry();
            return;
        }
        let columns = this._ncols || MIN_COLS;
        this._filteredEntries = filtered;
        this._buttons = new Array(filtered.length).fill(null);
        // Theme lengths are physical pixels; CSS px are scaled by St.
        const rowStyle = this._columnGap > 0
            ? 'spacing: ' + this._columnGap / Math.max(1, Number(global.ui_scale) || 1) + 'px;'
            : undefined;
        // Empty row containers reserve the full scroll extent. Only the
        // viewport, one adjacent row and the keyboard/menu source need icons.
        for (let start = 0; start < filtered.length; start += columns) {
            const actor = new Clutter.Actor({
                height: this._rowHeight,
                x_expand: true,
                layout_manager: new Clutter.BinLayout()
            });
            const box = new St.BoxLayout({
                x_align: Clutter.ActorAlign.CENTER,
                x_expand: true,
                ...(rowStyle ? { style: rowStyle } : {})
            });
            actor.add_actor(box);
            this._rowsBox.add_actor(actor);
            this._gridRows.push({ actor, box, start, end: Math.min(filtered.length, start + columns), populated: false });
        }
        if (this._viewportAdjustment)
            this._viewportAdjustment.value = scroll;
        else
            this._scrollToTop();
        // Build only what can paint on the first frame. The adjacent scroll
        // margin is populated by the already-coalesced low-priority idle.
        this._initialViewportPending = true;
        this._updateVisibleRows(false);
        if (restoreFocus) {
            const survivingIndex = filtered.findIndex(entry => entry.app === focusedApp);
            this._focusButtonAt(survivingIndex >= 0
                ? survivingIndex
                : Math.min(Math.max(0, focusedIndex), filtered.length - 1));
        }
        this._queueViewportUpdate();
    }
    _connectViewport() {
        if (this._viewportAdjustment)
            return;
        const adjustment = this._scrollView.get_vscroll_bar().get_adjustment();
        if (!adjustment)
            return;
        this._viewportAdjustment = adjustment;
        this._viewportSignalIds.push(adjustment.connect('notify::value', () => {
            this._lastViewportScrollMs = GLib.get_monotonic_time() / 1000;
            this._queueViewportUpdate();
        }));
        for (const signal of ['notify::page-size', 'notify::upper']) {
            this._viewportSignalIds.push(adjustment.connect(signal, () => {
                this._queueViewportUpdate();
                // Row measurements and edge margins reach St's adjustment on
                // allocation, possibly after the first keyboard scroll. Retry
                // only for geometry changes, never for ordinary wheel scrolling.
                this._queueFocusedButtonScroll();
            }));
        }
    }
    // Unmapping already took the buttons off the screen; hiding their boxes
    // keeps the next map from bringing all of them back in one step.
    _parkRows() {
        this._cancelReveal();
        for (const index of this._populatedRowIndexes)
            this._gridRows[index]?.box.hide();
    }
    _nextParkedRow() {
        const [first, last] = this._visibleRowRange;
        const parked = [...this._populatedRowIndexes].filter(index => this._gridRows[index] && !this._gridRows[index].box.visible);
        const offscreen = (index) => index >= first && index <= last ? 0 : 1;
        parked.sort((a, b) => offscreen(a) - offscreen(b) || a - b);
        return this._gridRows[parked[0]] ?? null;
    }
    _cancelReveal() {
        Lifecycle.removeLater(this._revealLaterId);
        this._revealLaterId = 0;
        Lifecycle.removeSource(this._revealIdleId);
        this._revealIdleId = 0;
    }
    // The first step runs before the frame that maps the grid is laid out and
    // painted, so what it shows is in it. The next ones must not wait for a
    // frame: on a still screen (animations off) nothing would ask for one.
    _startReveal() {
        if (this._revealLaterId || this._destroyed)
            return;
        this._revealLaterId = Meta.later_add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._revealLaterId = 0;
            this._revealRows();
            return false;
        });
    }
    _revealRows() {
        if (this._destroyed || !this.actor.mapped)
            return;
        const deadline = GLib.get_monotonic_time() / 1000 + GRID_REVEAL_FRAME_MS;
        let shown = 0;
        for (let row = this._nextParkedRow(); row; row = this._nextParkedRow()) {
            row.box.show();
            if (++shown >= this._revealRowsPerFrame && GLib.get_monotonic_time() / 1000 >= deadline)
                break;
        }
        if (!this._revealIdleId && this._nextParkedRow())
            this._revealIdleId = Mainloop.idle_add(() => {
                this._revealIdleId = 0;
                this._revealRows();
                return false;
            });
    }
    _cancelInitialPaint() {
        Lifecycle.disconnect(global.stage, this._initialPaintId);
        this._initialPaintId = 0;
    }
    _queueViewportUpdate() {
        if (this._destroyed || !this._rowsBuilt || this._viewportIdleId)
            return;
        this._viewportIdleId = Mainloop.idle_add(() => {
            this._viewportIdleId = 0;
            if (!this._destroyed && this.actor.visible) {
                if (this._availableWidth)
                    this.setAvailWidth(this._availableWidth);
                this._updateVisibleRows();
                if (!this._initialPaintId)
                    this._initialViewportPending = false;
            }
            return false;
        }, GLib.PRIORITY_LOW);
    }
    _populateRow(index) {
        const row = this._gridRows[index];
        if (!row || row.populated || this._rowBudget <= 0)
            return;
        this._rowBudget--;
        this._populatedRowIndexes.add(index);
        if (!this.actor.mapped)
            row.box.hide();
        // A prefetch step may have left the row partly built: go on from there.
        let next = row.start;
        while (next < row.end && this._buttons[next])
            next++;
        for (let i = next; i < row.end; i++) {
            if (i > next && GLib.get_monotonic_time() / 1000 >= this._rowDeadlineMs)
                return;
            const button = this._makeButton(this._filteredEntries[i]);
            button._overviewGridIndex = i;
            this._buttons[i] = button;
            row.box.add_actor(button);
        }
        row.populated = true;
        const measured = this._buttons[row.start]?.get_preferred_height(this._cellWidth)[1] || 0;
        if (Number.isFinite(measured) && measured > this._rowHeight) {
            this._rowHeight = Math.ceil(measured);
            for (const item of this._gridRows)
                item.actor.set_height(this._rowHeight);
            this._syncRowInsets();
            this._queueViewportUpdate();
        }
    }
    _getSampleButton() {
        let first = Infinity;
        for (const index of this._populatedRowIndexes)
            first = Math.min(first, index);
        const row = this._gridRows[first];
        return row ? this._buttons[row.start] : null;
    }
    _updateVisibleRows(includeOverscan = true) {
        if (this._gridRows.length === 0)
            return;
        includeOverscan = includeOverscan && !this._initialPaintId;
        this._connectViewport();
        // Theme lengths include display scaling. Mixing these with literal
        // CSS pixels would increasingly misidentify rows further down the grid.
        const node = this._rowsBox.get_theme_node();
        this._rowGap = Math.max(0, Math.round(node.get_length('spacing')));
        const sample = this._getSampleButton();
        const measured = sample?.get_preferred_height(this._cellWidth)[1] || 0;
        const height = Math.max(GRID_ROW_MIN_HEIGHT, Math.ceil(measured));
        if (Number.isFinite(height) && sample && height !== this._rowHeight) {
            this._rowHeight = height;
            for (const row of this._gridRows)
                row.actor.set_height(height);
        }
        this._syncRowInsets();
        // StViewport's adjustment uses the content box: CSS padding is outside
        // both the scroll range and page_size, and must not be added here.
        const value = Number(this._viewportAdjustment?.value) || 0;
        const pageSize = Number(this._viewportAdjustment?.page_size) || this.actor.height;
        const overscan = includeOverscan ? GRID_OVERSCAN_ROWS : 0;
        let stride = this._rowHeight + this._rowGap;
        const first = Math.max(0, Math.floor((value - this._edgeInset) / stride) - overscan);
        if (this._populatedRowIndexes.size === 0 && first < this._gridRows.length) {
            // Measure the first row before choosing the rest of the initial
            // viewport so HiDPI/large fonts do not over-mount extra rows.
            this._populateRow(first);
            stride = this._rowHeight + this._rowGap;
        }
        const end = Math.ceil((value + Math.max(this._rowHeight, pageSize) - this._edgeInset) / stride);
        // end is exclusive. The first frame only needs rows that intersect the viewport.
        const last = Math.min(this._gridRows.length - 1, end + (includeOverscan ? overscan : -1));
        for (let i = first; i <= last; i++)
            this._populateRow(i);
        this._visibleRowRange = [first, last];
        // Release rows outside the retained window. Visit only mounted rows: a
        // 600-app grid keeps many cheap row placeholders that wheel events
        // need not scan.
        const [keepFirst, keepLast] = this._retainedRowRange();
        const focus = global.stage.get_key_focus();
        const menuSource = this._contextMenu?._sourceActor || null;
        for (const i of this._populatedRowIndexes) {
            if (i >= keepFirst && i <= keepLast)
                continue;
            const row = this._gridRows[i];
            if (row && !(focus && row.actor.contains(focus)) &&
                !(menuSource && row.actor.contains(menuSource))) {
                for (let j = row.start; j < row.end; j++)
                    this._buttons[j] = null;
                row.box.destroy_all_children();
                row.box.show();
                row.populated = false;
                this._populatedRowIndexes.delete(i);
            }
        }
        if (includeOverscan)
            this._schedulePrefetch();
    }
    // The viewport's rows plus GRID_PREFETCH_PAGES pages on each side.
    _retainedRowRange() {
        const [first, last] = this._visibleRowRange;
        if (last < first)
            return [first, last];
        const reach = (last - first + 1) * GRID_PREFETCH_PAGES;
        return [Math.max(0, first - reach), Math.min(this._gridRows.length - 1, last + reach)];
    }
    _cancelPrefetch() {
        if (this._prefetchId)
            Mainloop.source_remove(this._prefetchId);
        this._prefetchId = 0;
    }
    _schedulePrefetch(delay = 0) {
        if (this._prefetchId || this._destroyed)
            return;
        const run = () => {
            this._prefetchId = 0;
            this._prefetchRow();
            return false;
        };
        this._prefetchId = delay > 0
            ? Mainloop.timeout_add(delay, run)
            : Mainloop.idle_add(run, GLib.PRIORITY_LOW);
    }
    // Mount part of a row near the viewport while nothing else is moving. A
    // whole row of icons used for the first time held the main loop for about
    // 30 ms on Mint 27, two frames if the user started scrolling right then.
    _prefetchRow() {
        if (this._destroyed || !this._rowsBuilt || !this.actor.visible || !this.actor.mapped ||
            this._initialPaintId || this._initialViewportPending || !this._gridRows.length)
            return;
        const sinceScroll = GLib.get_monotonic_time() / 1000 - this._lastViewportScrollMs;
        if (sinceScroll < GRID_PREFETCH_QUIET_MS || Main.overview.animationInProgress) {
            this._schedulePrefetch(GRID_PREFETCH_QUIET_MS);
            return;
        }
        const [first, last] = this._visibleRowRange;
        if (last < first)
            return;
        const [keepFirst, keepLast] = this._retainedRowRange();
        // Below the viewport (the usual scroll direction) first, then above.
        for (let step = 1; last + step <= keepLast || first - step >= keepFirst; step++) {
            for (const i of [last + step, first - step]) {
                if (i < keepFirst || i > keepLast)
                    continue;
                const row = this._gridRows[i];
                if (!row || row.populated)
                    continue;
                this._rowDeadlineMs = GLib.get_monotonic_time() / 1000 + GRID_PREFETCH_STEP_MS;
                try {
                    this._populateRow(i);
                }
                finally {
                    this._rowDeadlineMs = Infinity;
                }
                this._schedulePrefetch();
                return;
            }
        }
    }
    _syncRowInsets() {
        if (this._gridRows.length === 0)
            return;
        // Reserve clearance inside StViewport's content clip at both row edges.
        const scale = Math.max(1, Number(global.ui_scale) || 1);
        this._edgeInset = 2 * scale;
        const first = this._gridRows[0].actor;
        const last = this._gridRows[this._gridRows.length - 1].actor;
        if (first.margin_top !== this._edgeInset)
            first.margin_top = this._edgeInset;
        if (last.margin_bottom !== this._edgeInset)
            last.margin_bottom = this._edgeInset;
    }
    _scrollToTop() {
        try {
            let adjustment = this._scrollView
                .get_vscroll_bar()
                .get_adjustment();
            if (adjustment)
                adjustment.value = 0;
        }
        catch (e) {
            // Some Cinnamon/St versions create the scrollbar lazily.
        }
    }
    _makeButton(entry) {
        let app = entry.app;
        let icon = AppIcons.createAppIcon(app, this._iconSize);
        icon.set_x_align(Clutter.ActorAlign.CENTER);
        let label = new St.Label({
            text: entry.displayName || AppSearch.singleLine(app.get_name(), 80),
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            style_class: 'cmo-app-label'
        });
        label.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        // Names differ in their last words ("Settings for ..."). The style
        // reserves two lines in every cell, so all rows keep one height.
        label.clutter_text.set_line_wrap(true);
        label.clutter_text.set_line_wrap_mode?.(Pango.WrapMode.WORD_CHAR);
        let box = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            style_class: 'cmo-app-content'
        });
        box.add_actor(icon);
        box.add_actor(label);
        let button = new St.Button({
            reactive: true,
            can_focus: true,
            track_hover: true,
            style_class: 'cmo-app-button'
        });
        button.set_width(this._cellWidth);
        button.set_child(box);
        // Screen readers announce the full application name, not the
        // ellipsized label.
        button.label_actor = label;
        button.accessible_name = app.get_name() || label.text;
        Theme.bind(button, 'app');
        Theme.bind(label, 'appLabel', false, button);
        button._overviewApp = app;
        let hovered = false;
        let focused = false;
        let contextMenuOpen = false;
        let lastState = 'normal';
        let updateState = () => {
            const state = focused || contextMenuOpen ? 'selected' : hovered ? 'hover' : 'normal';
            if (state === lastState)
                return;
            lastState = state;
            // Keep icon/text textures at native scale; fractional zoom softens them.
            Theme.bind(button, 'app', state);
            Theme.bind(label, 'appLabel', false, button);
        };
        button._overviewSetContextMenuOpen = (open) => {
            contextMenuOpen = open;
            updateState();
        };
        button.connect('destroy', () => { delete button._overviewSetContextMenuOpen; });
        let activate = () => AppActions.activateApp(app);
        button._overviewActivate = activate;
        button.connect('clicked', activate);
        button.connect('button-press-event', (actor, event) => {
            let mouseButton = event.get_button();
            if (mouseButton === 3) {
                this.openAppContextMenu(app, button);
                return true;
            }
            if (mouseButton === 2) {
                AppActions.openNewAppWindow(app);
                return true;
            }
            return false;
        });
        button.connect('enter-event', () => {
            hovered = true;
            updateState();
        });
        button.connect('leave-event', () => {
            hovered = false;
            updateState();
        });
        button.connect('key-focus-in', () => {
            // Remove the native Cinnamon focus pseudo-class immediately so its
            // theme CSS ring (the white/black outline) is never rendered.
            // Our Theme.bind() 'selected' state provides the visual highlight.
            try {
                button.remove_style_pseudo_class('focus');
            }
            catch (e) { }
            focused = true;
            updateState();
        });
        button.connect('key-focus-out', () => {
            focused = false;
            updateState();
        });
        button.connect('notify::pseudo-class', () => {
            // Cinnamon may re-add 'focus' through internal paths; keep removing it.
            try {
                if (button.has_style_pseudo_class('focus'))
                    button.remove_style_pseudo_class('focus');
            }
            catch (e) { }
        });
        button.connect('key-press-event', (actor, event) => this._onButtonKeyPress(actor, event));
        if (this._workspaceDrag && typeof app.open_new_window === 'function') {
            const draggable = Extension.windowClone.makeOverviewDraggable(button);
            const source = {
                app,
                getDragActor: () => AppIcons.createAppIcon(app, this._iconSize),
                getDragActorSource: () => icon,
                _draggable: draggable
            };
            button._delegate = source;
            draggable.connect('drag-begin', (_draggable, time) => this._workspaceDrag?.begin(source, time));
            draggable.connect('drag-end', (_draggable, _time, success) => this._workspaceDrag?.end(source, success));
        }
        return button;
    }
    openAppContextMenu(app, sourceActor) {
        return !!app && !!this._contextMenu && this._contextMenu.open(app, sourceActor);
    }
    closeContextMenu(animate = true) {
        if (this._contextMenu)
            this._contextMenu.close(animate);
    }
    isContextMenuOpen() {
        return !!(this._contextMenu && this._contextMenu.isOpen());
    }
    focusFirst() {
        // Opening focus needs only its own visible row; the queued viewport
        // settle adds adjacent rows after the first turn.
        if (!this._initialViewportPending || this._layoutDirty)
            this.prepare(!this._initialViewportPending);
        return this._focusButtonAt(0);
    }
    focusLast() {
        this.prepare();
        return this._focusButtonAt(this._buttons.length - 1);
    }
    _focusButtonAt(index) {
        if (index < 0 || index >= this._buttons.length)
            return false;
        const row = Math.floor(index / this._ncols);
        this._populateRow(row);
        let button = this._buttons[index];
        if (!button)
            return false;
        // Focus does not wait for the row's turn in the reveal.
        this._gridRows[row].box.show();
        try {
            button.grab_key_focus();
        }
        catch (e) {
            global.stage.set_key_focus(button);
        }
        this._queueFocusedButtonScroll();
        return true;
    }
    _queueFocusedButtonScroll() {
        if (this._destroyed || !this.actor.visible || this._focusScrollIdleId)
            return;
        const focus = global.stage.get_key_focus();
        const index = focus?._overviewGridIndex;
        if (index === undefined || this._buttons[index] !== focus)
            return;
        this._focusScrollIdleId = Mainloop.idle_add(() => {
            this._focusScrollIdleId = 0;
            if (this._destroyed || !this.actor.visible)
                return false;
            // Read the current target instead of retaining a button that a
            // resize, filtering or catalog refresh may already have destroyed.
            const button = global.stage.get_key_focus();
            const current = button?._overviewGridIndex;
            if (button && current !== undefined && this._buttons[current] === button)
                this._ensureButtonVisible(button);
            return false;
        });
    }
    _focusSearchEntry() {
        if (this._onNavigateToSearch)
            this._onNavigateToSearch();
    }
    _onButtonKeyPress(button, event) {
        let index = button._overviewGridIndex;
        if (typeof index !== 'number' || index < 0)
            return false;
        let symbol = event.get_key_symbol();
        let modifiers = Cinnamon.get_event_state(event);
        if (modifiers & (Clutter.ModifierType.CONTROL_MASK |
            Clutter.ModifierType.MOD1_MASK | Clutter.ModifierType.MOD4_MASK |
            Clutter.ModifierType.SUPER_MASK))
            return false;
        let openContextMenu = symbol === Clutter.KEY_Menu ||
            (symbol === Clutter.KEY_F10 &&
                (modifiers & Clutter.ModifierType.SHIFT_MASK));
        if (openContextMenu) {
            this.openAppContextMenu(button._overviewApp, button);
            return true;
        }
        let columns = Math.max(1, this._ncols || 1);
        let target = index;
        switch (symbol) {
            case Clutter.KEY_Return:
            case Clutter.KEY_KP_Enter:
            case Clutter.KEY_space:
                if (button._overviewActivate)
                    button._overviewActivate();
                return true;
            case Clutter.KEY_Left:
            case Clutter.KEY_KP_Left:
                target = index + (St.Widget.get_default_direction() === St.TextDirection.RTL ? 1 : -1);
                break;
            case Clutter.KEY_Right:
            case Clutter.KEY_KP_Right:
                target = index + (St.Widget.get_default_direction() === St.TextDirection.RTL ? -1 : 1);
                break;
            case Clutter.KEY_Up:
            case Clutter.KEY_KP_Up:
                if (index < columns) {
                    this._focusSearchEntry();
                    return true;
                }
                target = index - columns;
                break;
            case Clutter.KEY_Down:
            case Clutter.KEY_KP_Down: {
                let nextRowStart = (Math.floor(index / columns) + 1) * columns;
                if (nextRowStart >= this._buttons.length) {
                    // Keep vertical navigation symmetric with the search bar:
                    // Down enters at the first app and Down from the final row
                    // returns to the bar; Up performs the reverse cycle.
                    this._focusSearchEntry();
                    return true;
                }
                target = Math.min(nextRowStart + (index % columns), this._buttons.length - 1);
                break;
            }
            case Clutter.KEY_Home:
            case Clutter.KEY_KP_Home:
                target = 0;
                break;
            case Clutter.KEY_End:
            case Clutter.KEY_KP_End:
                target = this._buttons.length - 1;
                break;
            case Clutter.KEY_Page_Up:
            case Clutter.KEY_KP_Page_Up:
                target = Math.max(0, index - columns * 3);
                break;
            case Clutter.KEY_Page_Down:
            case Clutter.KEY_KP_Page_Down:
                target = Math.min(this._buttons.length - 1, index + columns * 3);
                break;
            default:
                return false;
        }
        if (target < 0 || target >= this._buttons.length)
            return true;
        this._focusButtonAt(target);
        return true;
    }
    _ensureButtonVisible(button) {
        try {
            let adjustment = this._scrollView
                .get_vscroll_bar()
                .get_adjustment();
            if (!adjustment)
                return;
            const index = button._overviewGridIndex;
            if (index === undefined)
                return;
            // Reserved row geometry is available even before a newly mounted
            // End/Home destination receives its first native allocation.
            const row = Math.floor(index / Math.max(1, this._ncols));
            let relativeTop = this._edgeInset + row * (this._rowHeight + this._rowGap) - adjustment.value;
            let relativeBottom = relativeTop + this._rowHeight;
            let pageSize = adjustment.page_size || this._scrollView.height;
            const scale = Math.max(1, Number(global.ui_scale) || 1);
            let margin = Math.max(14 * scale, this._edgeInset);
            let target = adjustment.value;
            if (relativeTop < margin)
                target += relativeTop - margin;
            else if (relativeBottom > pageSize - margin)
                target += relativeBottom - pageSize + margin;
            let maximum = Math.max(adjustment.lower, adjustment.upper - adjustment.page_size);
            let nextScroll = Math.max(Number(adjustment.lower), Math.min(Number(maximum), Number(target)));
            if (Number.isFinite(nextScroll))
                adjustment.value = nextScroll;
        }
        catch (e) {
            // Allocation and scrollbars can still be settling after a rebuild.
        }
    }
    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._cancelInitialPaint();
        this._cancelReveal();
        this._cancelPrefetch();
        if (this._viewportIdleId)
            Mainloop.source_remove(this._viewportIdleId);
        this._viewportIdleId = 0;
        for (const id of this._viewportSignalIds)
            Lifecycle.disconnect(this._viewportAdjustment, id);
        this._viewportSignalIds = [];
        this._viewportAdjustment = null;
        this._gridRows = [];
        this._populatedRowIndexes.clear();
        this._filteredEntries = [];
        if (this._focusScrollIdleId) {
            Mainloop.source_remove(this._focusScrollIdleId);
            this._focusScrollIdleId = 0;
        }
        this._unwatchCatalog?.();
        this._unwatchCatalog = null;
        if (this._contextMenu) {
            this._contextMenu.destroy();
            this._contextMenu = null;
        }
        this._allApps = [];
        this._buttons = [];
        this._onNavigateToSearch = null;
        this._onAppsChanged = null;
        this.actor?.destroy();
    }
};
