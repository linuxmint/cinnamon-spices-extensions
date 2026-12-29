"use strict";
// searchResults.js - Search results panel for the Cinnamon Overview.
// File I/O is asynchronous; recent-document scoring is cooperatively sliced.
// Results are reconciled in place to avoid rebuilding unchanged UI on typing.
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const Theme = Extension.theme;
const Clutter = imports.gi.Clutter;
const GLib = imports.gi.GLib;
const Gio = imports.gi.Gio;
const Pango = imports.gi.Pango;
const St = imports.gi.St;
const Cinnamon = imports.gi.Cinnamon;
const Mainloop = imports.mainloop;
const Main = imports.ui.main;
const Util = imports.misc.util;
const Lifecycle = Extension.lifecycle;
const AppCatalog = Extension.appCatalog;
const AppSearch = Extension.appSearch;
const AppIcons = Extension.appIcons;
const AppActions = Extension.appActions;
const SearchFiles = Extension.searchFiles;
const SearchActions = Extension.searchActions;
const SearchPlaces = Extension.searchPlaces;
const SearchCalculator = Extension.searchCalculator;
const _ = Extension.constants.translate;
const MAX_APP_RESULTS = 6;
const MAX_FILE_RESULTS = 5;
// Keep result-tree reconciliation out of the inter-key gap.  The previous
// low-priority idle still ran between physical key presses, so creating themed
// rows after the first character could delay the next Clutter.Text event.
const SEARCH_RECONCILE_DELAY_MS = 100;
// Rows for the first keystroke of a search session are prepared after the
// Overview has settled: one row per low-priority idle, never during motion.
// Building six app rows, their sections and the Web row took 36-46 ms of the
// first result pass on the Mint 27 test machine; binding a prepared row only
// sets its icon and text. Cleared sessions return their rows to the pool.
const SEARCH_WARMUP_DELAY_MS = 300;
const SEARCH_WARMUP_RETRY_MS = 150;
// Typing restarts the search anyway; the scan itself is asynchronous and
// sliced, so a short settle delay is enough to skip mid-word keystrokes.
const FILE_SEARCH_DELAY_MS = 150;
// The best files found so far are shown this long after the scan starts and
// completed in place when it ends, instead of waiting for the whole budget.
const FILE_PREVIEW_MS = 120;
const RECENT_SEARCH_HEAD_START_MS = 40;
const FILE_SEARCH_BATCH_SIZE = 24;
// Gio enumeration is asynchronous, but processing the returned FileInfo array
// still runs on Cinnamon's compositor thread. Cap both items and elapsed CPU
// per callback so one fast filesystem batch cannot monopolize an input frame.
const FILE_SEARCH_PROCESS_BATCH_SIZE = 8;
const FILE_SEARCH_PROCESS_SLICE_US = 1500;
const RECENT_SCAN_BATCH_SIZE = 32;
const RECENT_SCAN_SLICE_US = 2000;
const IGNORED_SEARCH_DIRS = new Set([
    'node_modules',
    'target',
    'dist',
    'build',
    'venv',
    '__pycache__',
    'Cache',
    'CachedData',
    'GPUCache',
    'Code Cache'
]);
const MAX_SEARCH_QUERY_LENGTH = 512;
// Sign-in and tracking links are often longer than a sensible query.
const MAX_SEARCH_ADDRESS_LENGTH = 4096;
const MAX_MATH_EXPRESSION_LENGTH = 128;
const HOME_DIR = GLib.get_home_dir();
const _singleLine = AppSearch.singleLine;
function _sanitizeQuery(value) {
    const text = String(value ?? '').trim();
    // The field stops at the same length, so a text that fills it may be cut.
    if (text.length > MAX_SEARCH_QUERY_LENGTH && text.length < MAX_SEARCH_ADDRESS_LENGTH &&
        SearchActions.getWebUri(text))
        return text;
    return _singleLine(value, MAX_SEARCH_QUERY_LENGTH);
}
var SearchResults = class SearchResults {
    constructor(appEntries, onNavigateToSearch = null, onOpenAppContextMenu = null) {
        this._filePreviewId = 0;
        this._fileTraversalStartId = 0;
        this._activeFileEnumerator = null;
        this._closingFileEnumerators = new WeakSet();
        this._selectedResult = null;
        this._selectionExplicit = false;
        this._rowStateUpdates = new Map();
        this._webResult = null;
        this._places = null;
        this._placePaths = new Set();
        this._scoringWarmed = false;
        // Place rows of the current search session by URI. A place row only shows
        // its place, so typing on reuses it instead of rebuilding its icon,
        // labels and theme bindings on every keystroke.
        this._placeRows = new Map();
        this._trashFull = false;
        this._trashChecked = false;
        this._trashCancellable = null;
        this._trashIcon = null;
        this._webSection = null;
        this._webLabel = null;
        this._webUri = '';
        this._sections = new Map();
        this._usedSections = new Set();
        this._recentScanIdleId = 0;
        this._fileProcessIdleId = 0;
        this._fileSearchPending = false;
        this._pendingActivation = false;
        this._searchIdleId = 0;
        this._queuedQuery = null;
        this._queuedReadyCallback = null;
        this._appRows = new Map();
        this._spareAppRows = [];
        this._spareSections = new Map();
        this._warmupId = 0;
        this._emptyLabel = null;
        this._announced = null;
        this._placesSignalId = 0;
        this._unwatchCatalog = null;
        this._catalogDirty = false;
        this._queuedPreserveNavigation = false;
        try {
            this._init(appEntries, onNavigateToSearch, onOpenAppContextMenu);
        }
        catch (error) {
            Lifecycle.destroy(this.actor);
            throw error;
        }
    }
    _init(appEntries, onNavigateToSearch, onOpenAppContextMenu) {
        this.actor = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true
        });
        this._card = new St.BoxLayout({
            style_class: 'cmo-search-card',
            vertical: true,
            x_expand: true,
            y_expand: true
        });
        try {
            this._card.clip_to_allocation = true;
        }
        catch (e) {
            // Not available on every St version.
        }
        this.actor.add_actor(this._card);
        Theme.bind(this._card, 'card');
        this._scrollView = new St.ScrollView({
            x_fill: true,
            y_fill: true,
            x_expand: true,
            y_expand: true
        });
        let Gtk = imports.gi.Gtk;
        this._scrollView.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC);
        this._card.add_actor(this._scrollView);
        Theme.bindScrollBar(this._scrollView, 'cardScroll');
        this._content = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'cmo-search-content'
        });
        this._scrollView.add_actor(this._content);
        this._fileSearchTimeoutId = 0;
        this._fileSearchDeadlineId = 0;
        this._fileSearchCancellable = null;
        this._activeFileEnumerator = null;
        this._fileSearchGeneration = 0;
        this._placesSignalId = Main.placesManager.connect('places-updated', () => { this._places = null; });
        this._lastQuery = '';
        this._destroyed = false;
        this._resultButtons = [];
        this._availableWidth = 0;
        this._availableHeight = 1;
        this._focusScrollIdleId = 0;
        this._onNavigateToSearch = typeof onNavigateToSearch === 'function'
            ? onNavigateToSearch
            : null;
        this._onOpenAppContextMenu =
            typeof onOpenAppContextMenu === 'function'
                ? onOpenAppContextMenu
                : null;
        this._allApps = appEntries?.slice() ?? [];
        if (appEntries === null) {
            // Leave the catalog walk to the first debounced search render.
            this._catalogDirty = true;
            this._unwatchCatalog = AppCatalog.watchAppCatalog(() => {
                this._catalogDirty = true;
                const query = this._queuedQuery ?? this._lastQuery;
                if (query)
                    this.queueSearch(query, this._queuedReadyCallback, true);
            });
        }
        else if (this._allApps.length === 0) {
            this._loadApps();
        }
    }
    queueSearch(query, onReady = null, refresh = false) {
        if (this._destroyed)
            return;
        const sanitized = _sanitizeQuery(query);
        if (!refresh && sanitized === this._lastQuery && this._queuedQuery === null) {
            if (onReady && sanitized)
                onReady(sanitized);
            return;
        }
        if (sanitized === this._queuedQuery) {
            if (refresh)
                this._queuedPreserveNavigation = sanitized === this._lastQuery;
            // The newest Overview request owns readiness for this query. This
            // keeps repeated Clutter.Text notifications from leaving a stale
            // callback behind while still coalescing the expensive build.
            this._queuedReadyCallback = onReady;
            return;
        }
        // Invalidate old asynchronous work immediately, while coalescing UI
        // construction from consecutive text notifications into one timer.
        this._cancelFileSearch();
        this._queuedQuery = sanitized;
        this._queuedPreserveNavigation = refresh && sanitized === this._lastQuery;
        this._queuedReadyCallback = onReady;
        if (this._searchIdleId) {
            Lifecycle.removeSource(this._searchIdleId);
            this._searchIdleId = 0;
        }
        // 100 ms is long enough to stay outside ordinary inter-key gaps while
        // still feeling immediate after the user pauses. Crucially, the
        // Overview no longer has a second independent timer: Search becomes
        // visible only after this synchronous result pass reports ready.
        this._searchIdleId = Mainloop.timeout_add(SEARCH_RECONCILE_DELAY_MS, () => {
            this._searchIdleId = 0;
            this.flushSearch();
            return false;
        });
    }
    flushSearch() {
        if (this._queuedQuery === null)
            return;
        const query = this._queuedQuery;
        const onReady = this._queuedReadyCallback;
        const preserveNavigation = this._queuedPreserveNavigation;
        this._queuedReadyCallback = null;
        this.search(query, preserveNavigation);
        const rendered = _sanitizeQuery(query);
        if (onReady && !this._destroyed && rendered && this._lastQuery === rendered)
            onReady(rendered);
    }
    _cancelQueuedSearch() {
        if (this._searchIdleId)
            Lifecycle.removeSource(this._searchIdleId);
        this._searchIdleId = 0;
        this._queuedQuery = null;
        this._queuedReadyCallback = null;
        this._queuedPreserveNavigation = false;
    }
    search(query, preserveNavigation = false) {
        if (this._destroyed)
            return;
        const selected = preserveNavigation ? this._selectedResult : null;
        const explicit = preserveNavigation && this._selectionExplicit;
        const hadFocus = preserveNavigation && this.containsKeyboardFocus();
        const hadQueuedQuery = this._queuedQuery !== null;
        this._cancelQueuedSearch();
        let sanitizedQuery = _sanitizeQuery(query);
        if (!hadQueuedQuery && sanitizedQuery === this._lastQuery && sanitizedQuery)
            return;
        this._cancelFileSearch();
        if (!this._lastQuery && sanitizedQuery) {
            this._trashChecked = false; // A new search session.
        }
        this._lastQuery = sanitizedQuery;
        if (!sanitizedQuery) {
            // Unmap first so destroying result rows cannot trigger visible
            // relayout/paint work on the clear frame.
            this.actor.hide();
            this._clearContent();
        }
        else {
            this._beginContentUpdate();
        }
        if (!this._lastQuery)
            return;
        // Visibility belongs to Overview. Build and size the first synchronous
        // result pass while this actor is still hidden; the owner maps it only
        // after queueSearch() publishes readiness. This prevents an empty card
        // frame from appearing ahead of its rows.
        if (this._catalogDirty) {
            this._catalogDirty = false;
            this._loadApps();
        }
        let hasCalculatorResult = this._buildCalcSection(this._lastQuery);
        this._buildAppsSection(this._lastQuery);
        this._buildPlacesSection(this._lastQuery);
        for (const [app, button] of this._appRows) {
            if (this._resultButtons.includes(button))
                continue;
            this._appRows.delete(app);
            this._retireAppRow(button);
        }
        this._buildWebSection(this._lastQuery);
        this._finishContentUpdate();
        if (preserveNavigation && selected && this._resultButtons.includes(selected))
            this._selectResult(selected, explicit);
        else {
            this.resetNavigation();
            if (preserveNavigation && hadFocus) {
                if (this._selectedResult === this._webResult && this._webUri !== this._lastQuery)
                    this._focusSearchEntry();
                else
                    this.focusFirst();
            }
        }
        // Arithmetic and explicit URIs already have deterministic answers.
        // A one-character file search is intentionally avoided because it is
        // broad, noisy and needlessly expensive.
        let fileQueryInfo = SearchFiles.prepareFileSearchQuery(this._lastQuery);
        this._fileSearchPending = Extension.constants.preferences.fileSearch && !hasCalculatorResult &&
            !SearchActions.looksLikeExplicitUri(this._lastQuery) && fileQueryInfo.compactLength >= 2;
        this._syncEmptyState();
        this._announceSelected();
        if (!this._fileSearchPending)
            return;
        let currentQuery = this._lastQuery;
        let generation = this._fileSearchGeneration;
        this._fileSearchTimeoutId = Mainloop.timeout_add(FILE_SEARCH_DELAY_MS, () => {
            this._fileSearchTimeoutId = 0;
            if (!this._destroyed &&
                this._lastQuery === currentQuery &&
                this._fileSearchGeneration === generation) {
                this._startFileSearch(currentQuery, generation);
            }
            return false;
        });
    }
    setApps(entries, refresh = false) {
        this._allApps = entries;
        const query = this._queuedQuery ?? this._lastQuery;
        if (refresh && query)
            this.queueSearch(query, this._queuedReadyCallback, true);
    }
    setAvailableSize(width, height) {
        this._availableWidth = Math.max(0, Math.floor(width || 0));
        this._availableHeight = Math.max(1, Math.floor(height || 1));
        this._syncAdaptiveHeight();
    }
    // Search is a compact floating surface, not a full-height page.  Keep the
    // card close to the amount of rendered content and let the ScrollView take
    // over only when the result set no longer fits the available workspace.
    // This avoids a large empty outlined rectangle for a single Web/app result.
    _syncAdaptiveHeight() {
        if (this._destroyed || !this.actor || this._availableHeight <= 0)
            return;
        const scale = Math.max(1, Number(global.ui_scale) || 1);
        let sectionCount = 0;
        let rowCount = 0;
        for (const section of this._sections.values()) {
            const buttons = section.rows.get_children();
            if (!section.actor.mapped)
                Theme.ensureStyles(section.actor);
            // StViewport scrolls from minimum sizes; a shrinkable button can
            // otherwise compress below its text instead of enabling scrolling.
            for (const button of buttons) {
                if (!button.mapped)
                    Theme.ensureStyles(button);
                button.set_height(-1);
                const height = button.get_preferred_height(Math.max(1, this._availableWidth))[1];
                if (Number.isFinite(height) && height > 0)
                    button.set_height(Math.ceil(height));
            }
            const rows = buttons.length;
            if (rows <= 0)
                continue;
            sectionCount++;
            rowCount += rows;
        }
        // The CSS uses a compact 10px content inset, section headings and
        // roughly 44-50px result rows.  The estimate is intentionally a little
        // generous; the real St preferred height can only increase it.
        const estimated = (20 +
            sectionCount * 30 +
            rowCount * 48 +
            Math.max(0, sectionCount - 1)) * scale;
        let natural = 0;
        try {
            natural = Number(this._card.get_preferred_height(Math.max(1, this._availableWidth))[1]);
        }
        catch (e) { }
        if (!Number.isFinite(natural) || natural < 0)
            natural = 0;
        const compactFloor = 88 * scale;
        const wanted = Math.max(compactFloor, estimated, natural);
        const target = Math.max(1, Math.min(this._availableHeight, Math.ceil(wanted)));
        if (this.actor.height !== target)
            this.actor.set_height(target);
    }
    cancelSearch() {
        this._cancelQueuedSearch();
        this._cancelFileSearch();
    }
    clear() {
        if (this._destroyed)
            return;
        this.cancelSearch();
        this.actor.hide();
        this._clearContent();
        this._lastQuery = '';
    }
    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._trashCancellable?.cancel();
        this._trashCancellable = null;
        this._trashIcon = null;
        this._unwatchCatalog?.();
        this._unwatchCatalog = null;
        this._cancelWarmup();
        Main.placesManager.disconnect(this._placesSignalId);
        // Pooled rows and kept sections are not under this.actor.
        for (const button of this._spareAppRows)
            button.destroy();
        this._spareAppRows = [];
        for (const section of this._spareSections.values())
            section.actor.destroy();
        this._spareSections.clear();
        this._placeRows.clear();
        this.cancelSearch();
        this._cancelFocusScroll();
        this._allApps = [];
        this._resultButtons = [];
        this._selectedResult = null;
        this._rowStateUpdates.clear();
        this._sections.clear();
        this._usedSections.clear();
        this._webLabel = null;
        for (const button of this._appRows.values())
            button.destroy();
        this._appRows.clear();
        this._webResult = null;
        this._webSection = null;
        this._onNavigateToSearch = null;
        this._onOpenAppContextMenu = null;
        this.actor.destroy();
    }
    _cancelFocusScroll() {
        if (!this._focusScrollIdleId)
            return;
        Lifecycle.removeSource(this._focusScrollIdleId);
        this._focusScrollIdleId = 0;
    }
    _cancelFileSearch() {
        Lifecycle.removeSource(this._fileTraversalStartId);
        this._fileTraversalStartId = 0;
        if (this._recentScanIdleId)
            Lifecycle.removeSource(this._recentScanIdleId);
        this._recentScanIdleId = 0;
        if (this._fileProcessIdleId)
            Lifecycle.removeSource(this._fileProcessIdleId);
        this._fileProcessIdleId = 0;
        this._fileSearchPending = false;
        this._pendingActivation = false;
        if (this._fileSearchTimeoutId) {
            Lifecycle.removeSource(this._fileSearchTimeoutId);
            this._fileSearchTimeoutId = 0;
        }
        if (this._fileSearchDeadlineId) {
            Lifecycle.removeSource(this._fileSearchDeadlineId);
            this._fileSearchDeadlineId = 0;
        }
        if (this._filePreviewId) {
            Lifecycle.removeSource(this._filePreviewId);
            this._filePreviewId = 0;
        }
        if (this._activeFileEnumerator)
            this._closeEnumerator(this._activeFileEnumerator);
        if (this._fileSearchCancellable) {
            this._fileSearchCancellable.cancel();
            this._fileSearchCancellable = null;
        }
        this._fileSearchGeneration++;
    }
    _isCurrentFileSearch(generation, cancellable) {
        return !this._destroyed &&
            generation === this._fileSearchGeneration &&
            this._fileSearchCancellable === cancellable &&
            !cancellable.is_cancelled();
    }
    _beginContentUpdate() {
        this._cancelFocusScroll();
        this._selectionExplicit = false;
        this._usedSections.clear();
        // Files and the calculator are query-specific. App rows and the Web
        // action remain attached, retaining icon textures and theme/layout state.
        for (const title of [_('Files'), _('Calculator')]) {
            const section = this._sections.get(title);
            if (!section)
                continue;
            if (this._selectedResult && section.actor.contains(this._selectedResult))
                this._selectResult(null, false);
            for (const button of section.rows.get_children())
                this._rowStateUpdates.delete(button);
            section.actor.destroy();
            this._sections.delete(title);
        }
        this._resultButtons = [];
    }
    _finishContentUpdate() {
        const retained = new Set(this._resultButtons);
        if (this._selectedResult && !retained.has(this._selectedResult))
            this._selectResult(null, false);
        for (const button of this._rowStateUpdates.keys())
            if (!retained.has(button))
                this._rowStateUpdates.delete(button);
        for (const title of Array.from(this._sections.keys())) {
            if (!this._usedSections.has(title))
                this._releaseSection(title);
        }
        // Put existing sections in semantic order without reparenting an
        // unchanged app row (reparenting can invalidate allocation and focus).
        const desired = Array.from(this._usedSections);
        for (let i = 0; i < desired.length; i++) {
            const actor = this._sections.get(desired[i]).actor;
            this._placeRow(this._content, actor, i);
        }
        this._syncSeparators();
        this._syncAdaptiveHeight();
    }
    // With web search off a query can match nothing at all: say so, instead of
    // leaving an empty card. A file search in progress may still find something.
    _syncEmptyState() {
        const empty = !!this._lastQuery && this._sections.size === 0 && !this._fileSearchPending;
        if (!empty && !this._emptyLabel)
            return;
        if (!this._emptyLabel) {
            this._emptyLabel = new St.Label({
                text: _('No results found'),
                x_expand: true,
                y_expand: true,
                visible: false,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'cmo-empty cmo-result-label'
            });
            Theme.bind(this._emptyLabel, 'description');
            this._card.insert_child_below(this._emptyLabel, this._scrollView);
        }
        if (empty && !this._emptyLabel.visible)
            Extension.constants.announce(this.actor, this._emptyLabel.text);
        this._emptyLabel.visible = empty;
        // The empty list would take half of the card below the message.
        this._scrollView.visible = !empty;
        this._syncAdaptiveHeight();
    }
    _placeRow(parent, actor, index) {
        const children = parent.get_children();
        if (children[index] === actor)
            return;
        if (children[index]) {
            // insert_child_below() requires an unparented child in Clutter.
            // Reorder retained children without changing mapping/focus state.
            if (actor.get_parent() === parent)
                parent.set_child_below_sibling(actor, children[index]);
            else
                parent.insert_child_below(actor, children[index]);
        }
        else if (actor.get_parent() !== parent)
            parent.add_actor(actor);
        else
            actor.raise_top();
    }
    _syncSeparators() {
        this._content.get_children().forEach((item, index) => {
            if (index === 0)
                item.get_first_child()?.hide();
            else
                item.get_first_child()?.show();
        });
    }
    _clearContent() {
        this._cancelFocusScroll();
        this._selectResult(null, false);
        this._selectionExplicit = false;
        for (const button of this._appRows.values())
            this._retireAppRow(button);
        this._appRows.clear();
        for (const title of Array.from(this._sections.keys()))
            this._releaseSection(title);
        this._rowStateUpdates.clear();
        this._usedSections.clear();
        this._webUri = '';
        this._resultButtons = [];
        this._emptyLabel?.hide();
        this._announced = null;
        this._content.destroy_all_children();
    }
    _addSection(title, before = null) {
        this._usedSections.add(title);
        const existing = this._sections.get(title);
        if (existing)
            return existing.rows;
        const section = this._spareSections.get(title) ?? this._createSection(title);
        this._spareSections.delete(title);
        if (before)
            this._content.insert_child_below(section.actor, before);
        else
            this._content.add_actor(section.actor);
        this._syncSeparators();
        this._sections.set(title, section);
        return section.rows;
    }
    // Keep a section together so late local files can precede the web row
    // without rebuilding existing buttons or disturbing keyboard focus.
    _createSection(title) {
        const section = new St.BoxLayout({ vertical: true, x_expand: true });
        const separator = new St.Widget({
            x_expand: true,
            style_class: 'cmo-separator'
        });
        section.add_actor(separator);
        Theme.bind(separator, 'separator');
        // A Bin gives the heading the complete horizontal allocation. Some
        // Cinnamon themes otherwise collapse a bare label to a few pixels and
        // render headings such as "Web" as "W...".
        let header = new St.Bin({
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            style_class: 'cmo-section-heading'
        });
        let label = new St.Label({
            text: title,
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
            style_class: 'cmo-heading'
        });
        label.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        label.clutter_text.set_line_wrap(false);
        try {
            label.clutter_text.set_single_line_mode(true);
        }
        catch (e) { }
        header.set_child(label);
        Theme.bind(label, 'heading');
        section.add_actor(header);
        let rows = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'cmo-result-rows'
        });
        section.add_actor(rows);
        return { actor: section, rows };
    }
    _buildCalcSection(query) {
        if (!SearchCalculator.isMathExpression(query))
            return false;
        let result = SearchCalculator.evaluateMathExpression(query);
        if (result === null)
            return false;
        let rows = this._addSection(_('Calculator'));
        let calculatorExpression = SearchCalculator.prepareCalculatorExpression(query);
        let resultText = String(result);
        let icon = new St.Icon({
            icon_name: 'accessories-calculator-symbolic',
            icon_size: 28
        });
        let textBox = new St.BoxLayout({
            vertical: true,
            style: 'spacing: 4px;'
        });
        let expressionLabel = new St.Label({
            text: _singleLine(query, MAX_MATH_EXPRESSION_LENGTH),
            style_class: 'cmo-result-description'
        });
        expressionLabel.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        let resultLabel = new St.Label({
            text: '= ' + resultText,
            style_class: 'cmo-result-label'
        });
        let actionLabel = new St.Label({
            text: _('Open this calculation in the calculator'),
            style_class: 'cmo-result-description'
        });
        resultLabel.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        actionLabel.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        textBox.add_actor(expressionLabel);
        textBox.add_actor(resultLabel);
        textBox.add_actor(actionLabel);
        rows.add_actor(this._wrapRow(icon, textBox, () => {
            if (this._openCalculator(calculatorExpression, result))
                Main.overview.hide();
        }));
        return true;
    }
    // Fails quietly when the program is not installed: the next one is tried.
    _spawnCalculator(argv) {
        try {
            return !!Util.trySpawn(argv);
        }
        catch (e) {
            return false;
        }
    }
    _copyCalculatorResult(result) {
        try {
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, String(result));
            return true;
        }
        catch (e) {
            global.logError('SearchResults calculator clipboard failed', e);
            return false;
        }
    }
    _notifyCalculatorFallback(message) {
        try {
            Main.notify(_('Calculator'), message);
        }
        catch (e) { }
    }
    _openCalculator(expression, result) {
        let copied = this._copyCalculatorResult(result);
        // GNOME Calculator has a real GUI preload option. A literal "\\n"
        // becomes a newline through GLib string compression inside the app;
        // the empty line then asks Calculator to solve the supplied expression.
        if (this._spawnCalculator([
            'gnome-calculator',
            '--equation',
            expression + '\\n'
        ])) {
            return true;
        }
        let appSystem = Cinnamon.AppSystem.get_default();
        let gnomeFlatpakApp = appSystem.lookup_app('org.gnome.Calculator.desktop');
        if (gnomeFlatpakApp && this._spawnCalculator([
            'flatpak',
            'run',
            'org.gnome.Calculator',
            '--equation',
            expression + '\\n'
        ])) {
            return true;
        }
        // Qalculate accepts a remaining command-line argument as an expression,
        // puts it in the GUI and evaluates it.
        if (this._spawnCalculator(['qalculate-gtk', expression.replace(/^-/, ' -')]))
            return true;
        // MATE Calculator, Galculator and KCalc do not expose a stable GUI
        // preload argument. Notify the user after opening one of them so the
        // copied fallback is explicit rather than silently opening blank.
        let fallbackIds = [
            'mate-calc.desktop',
            'galculator.desktop',
            'kcalc.desktop'
        ];
        for (let i = 0; i < fallbackIds.length; i++) {
            let app = appSystem.lookup_app(fallbackIds[i]);
            if (!app)
                continue;
            app.open_new_window(-1);
            if (copied) {
                this._notifyCalculatorFallback(_('Result copied. Paste it into the calculator with Ctrl+V.'));
            }
            return true;
        }
        let fallbackCommands = ['mate-calc', 'galculator', 'kcalc'];
        for (let i = 0; i < fallbackCommands.length; i++) {
            if (this._spawnCalculator([fallbackCommands[i]])) {
                if (copied) {
                    this._notifyCalculatorFallback(_('Result copied. Paste it into the calculator with Ctrl+V.'));
                }
                return true;
            }
        }
        if (copied) {
            this._notifyCalculatorFallback(_('No compatible calculator was found; the result was copied.'));
        }
        else {
            this._notifyCalculatorFallback(_('No compatible calculator was found.'));
        }
        return false;
    }
    _loadApps() {
        // Both views share the same complete metadata and invalidation owner.
        try {
            this._allApps = AppCatalog.getAppCatalog();
        }
        catch (error) {
            global.logError('SearchResults._loadApps failed', error);
        }
    }
    _buildAppsSection(query) {
        const matches = AppSearch.findAppMatches(this._allApps, query, MAX_APP_RESULTS);
        // Rows whose app left the results are unbound but stay in their
        // section, so the next app binds in place: taking a row out and
        // putting it back makes St resolve its style again (about 1.5 ms per
        // row on the test machine). Only rows left over leave the section.
        const wanted = new Set(matches.map(match => match.app));
        const freed = [];
        for (const [app, button] of this._appRows) {
            if (wanted.has(app))
                continue;
            this._appRows.delete(app);
            this._unbindAppRow(button);
            freed.push(button);
        }
        if (matches.length === 0) {
            for (const button of freed)
                this._parkAppRow(button);
            return;
        }
        let rows = this._addSection(_('Applications'));
        for (let i = 0; i < matches.length; i++) {
            let match = matches[i];
            const cached = this._appRows.get(match.app);
            if (cached) {
                cached._overviewRefreshApp(match);
                cached._overviewSearchIndex = this._resultButtons.length;
                this._resultButtons.push(cached);
                this._placeRow(rows, cached, i);
                continue;
            }
            const button = freed.shift() ?? this._spareAppRows.pop() ?? this._createAppRow();
            button._overviewBindApp(match);
            this._registerResult(button);
            this._appRows.set(match.app, button);
            this._placeRow(rows, button, i);
        }
        for (const button of freed)
            this._parkAppRow(button);
    }
    // An app row that can be bound to whichever app matches: binding swaps its icon, text,
    // accessible name and actions. Rows outlive search sessions in a pool.
    _createAppRow() {
        let bound = null;
        let rendered = null;
        const iconSize = Extension.constants.px(30);
        let icon = new St.Widget({ width: iconSize, height: iconSize });
        const textBox = new St.BoxLayout({
            vertical: true,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 3px;'
        });
        const nameLabel = new St.Label({ style_class: 'cmo-result-label' });
        nameLabel.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        textBox.add_actor(nameLabel);
        const descriptionLabel = new St.Label({ style_class: 'cmo-result-description' });
        descriptionLabel.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        textBox.add_actor(descriptionLabel);
        // Cinnamon retains App identity when desktop metadata changes.
        const refresh = (entry) => {
            if (entry !== rendered) {
                const iconBin = icon.get_parent();
                if (iconBin && !AppIcons.retargetAppIcon(icon, entry.app, 30)) {
                    const previous = icon;
                    icon = AppIcons.createAppIcon(entry.app, 30);
                    iconBin.set_child(icon);
                    previous.destroy();
                }
                rendered = entry;
            }
            const name = entry.displayName || _singleLine(entry.app.get_name(), 160);
            if (nameLabel.text !== name)
                nameLabel.text = name;
            let description = entry.description;
            if (description === undefined) {
                try {
                    description = entry.app.get_description?.() || null;
                }
                catch (e) {
                    description = null;
                }
            }
            const text = _singleLine(description, 240);
            if (descriptionLabel.text !== text)
                descriptionLabel.text = text;
            descriptionLabel.visible = !!text;
        };
        const button = Object.assign(this._wrapRow(icon, textBox, () => {
            if (bound)
                AppActions.activateApp(bound.app);
        }, this._onOpenAppContextMenu
            ? (sourceActor, pointer) => {
                if (bound)
                    this._onOpenAppContextMenu?.(bound.app, sourceActor, pointer);
            }
            : null), {
            _overviewRefreshApp: refresh,
            _overviewBindApp: (entry) => {
                bound = entry;
                refresh(entry);
            },
            // A pooled row must not keep an uninstalled App alive or act on it.
            _overviewUnbindApp: () => { bound = null; }
        });
        // _wrapRow registers a visible result; this row registers when bound.
        this._unregisterResult(button);
        return button;
    }
    _registerResult(button) {
        if (button._overviewUpdateState)
            this._rowStateUpdates.set(button, button._overviewUpdateState);
        button._overviewSearchIndex = this._resultButtons.length;
        this._resultButtons.push(button);
    }
    _unregisterResult(button) {
        const index = this._resultButtons.indexOf(button);
        if (index >= 0)
            this._resultButtons.splice(index, 1);
        this._rowStateUpdates.delete(button);
    }
    // Detach an app row for a later search instead of destroying it.
    _retireAppRow(button) {
        this._unbindAppRow(button);
        this._parkAppRow(button);
    }
    _unbindAppRow(button) {
        if (this._selectedResult === button)
            this._selectResult(null, false);
        this._unregisterResult(button);
        button._overviewResetState?.();
        button._overviewUnbindApp();
    }
    _parkAppRow(button) {
        button.get_parent()?.remove_actor(button);
        if (!this._destroyed && this._spareAppRows.length < MAX_APP_RESULTS)
            this._spareAppRows.push(button);
        else
            button.destroy();
    }
    // Sections that every search session uses are kept for the next one.
    _releaseSection(title) {
        const section = this._sections.get(title);
        if (!section)
            return;
        this._sections.delete(title);
        if (title === _('Places'))
            for (const uri of Array.from(this._placeRows.keys()))
                this._dropPlaceRow(uri);
        const reusable = title === _('Applications') || title === _('Places') ||
            (title === _('Web') && this._webResult && section.actor.contains(this._webResult));
        if (!reusable || this._destroyed) {
            if (title === _('Web'))
                this._forgetWebRow();
            section.actor.destroy();
            return;
        }
        if (this._webResult && section.actor.contains(this._webResult)) {
            if (this._selectedResult === this._webResult)
                this._selectResult(null, false);
            this._unregisterResult(this._webResult);
            this._webResult._overviewResetState?.();
        }
        section.actor.get_parent()?.remove_actor(section.actor);
        this._spareSections.set(title, section);
    }
    _forgetWebRow() {
        this._webResult = null;
        this._webSection = null;
        this._webLabel = null;
        this._webUri = '';
        // A section kept for the next query still holds the forgotten row, and
        // the next address would be added below it.
        const spare = this._spareSections.get(_('Web'));
        this._spareSections.delete(_('Web'));
        spare?.actor.destroy();
    }
    scheduleWarmup() {
        if (this._destroyed || this._warmupId)
            return;
        this._warmupId = Mainloop.timeout_add(SEARCH_WARMUP_DELAY_MS, () => {
            this._warmupId = 0;
            this._warmupStep();
            return false;
        });
    }
    _cancelWarmup() {
        if (this._warmupId)
            Lifecycle.removeSource(this._warmupId);
        this._warmupId = 0;
    }
    // Prepare one piece per low-priority idle; a search in progress owns the
    // rows, and Overview motion keeps the main loop for its frames.
    _warmupStep() {
        if (this._destroyed || this._lastQuery || this._queuedQuery !== null)
            return;
        if (Main.overview.animationInProgress) {
            this._warmupId = Mainloop.timeout_add(SEARCH_WARMUP_RETRY_MS, () => {
                this._warmupId = 0;
                this._warmupStep();
                return false;
            });
            return;
        }
        const appsTitle = _('Applications'), webTitle = _('Web');
        if (this._catalogDirty) {
            // The first search after login otherwise walks every desktop
            // entry in its result pass (about 21 ms on the test machine).
            this._catalogDirty = false;
            this._loadApps();
        }
        else if (!this._scoringWarmed) {
            // The first key otherwise compiles the scorers and the fuzzy
            // character masks of every name (about 6-8 ms on the test
            // machine). A query nothing matches runs both passes over the
            // whole catalog; the next real query does not extend it.
            this._scoringWarmed = true;
            AppSearch.findAppMatches(this._allApps, 'qxz', MAX_APP_RESULTS);
            SearchPlaces.findPlaceMatches(this._getPlaces(), 'qxz');
        }
        else if (!this._sections.has(appsTitle) && !this._spareSections.has(appsTitle)) {
            this._spareSections.set(appsTitle, this._createSection(appsTitle));
        }
        else if (this._spareAppRows.length + this._appRows.size < MAX_APP_RESULTS) {
            this._spareAppRows.push(this._createAppRow());
        }
        else if (Extension.constants.preferences.webSearch && !this._webResult &&
            !this._sections.has(webTitle) && !this._spareSections.has(webTitle)) {
            const section = this._createSection(webTitle);
            const row = this._createWebRow('');
            this._unregisterResult(row);
            section.rows.add_actor(row);
            this._webResult = row;
            this._webSection = section.actor;
            this._spareSections.set(webTitle, section);
        }
        else {
            return;
        }
        this._warmupId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._warmupId = 0;
            this._warmupStep();
            return false;
        });
    }
    _scanRecentFiles(queryInfo, generation, cancellable, overBudget, onCandidate, onDone) {
        let recentInfos = [];
        try {
            recentInfos = Cinnamon.DocSystem?.get_default()?.get_all() || [];
        }
        catch (e) { /* The search goes on without recent files. */ }
        let index = 0;
        let pending = 0;
        let scanned = false;
        let completed = false;
        const seenPaths = new Set();
        const complete = () => {
            if (!completed && scanned && pending === 0 &&
                this._isCurrentFileSearch(generation, cancellable)) {
                completed = true;
                onDone();
            }
        };
        const scan = () => {
            if (!this._isCurrentFileSearch(generation, cancellable))
                return false;
            this._recentScanIdleId = 0;
            const deadline = GLib.get_monotonic_time() + RECENT_SCAN_SLICE_US;
            let processed = 0;
            while (index < recentInfos.length && !overBudget() &&
                pending < FILE_SEARCH_PROCESS_BATCH_SIZE &&
                processed < RECENT_SCAN_BATCH_SIZE &&
                (processed === 0 || GLib.get_monotonic_time() < deadline)) {
                const rank = index++;
                processed++;
                try {
                    const info = recentInfos[rank];
                    const uri = info?.get_uri();
                    if (!uri || !uri.startsWith('file:'))
                        continue;
                    // Score cached GTK metadata before creating a Gio.File or
                    // resolving an icon. Never stat every recent file on the UI
                    // thread (including paths on slow/disconnected mounts).
                    const name = info.get_display_name() || GLib.path_get_basename(uri);
                    let baseScore = SearchFiles.scoreFileName(name, queryInfo);
                    if (baseScore === null && queryInfo.words.length > 1) {
                        const lastSlash = uri.lastIndexOf('/');
                        let parentRaw = lastSlash > 7 ? uri.slice(7, lastSlash) : '';
                        try {
                            parentRaw = decodeURIComponent(parentRaw);
                        }
                        catch (_e) { }
                        const parentWords = SearchFiles.searchParentWords(parentRaw);
                        baseScore = SearchFiles.scoreFileWithParent(name, parentWords, queryInfo);
                    }
                    if (baseScore === null)
                        continue;
                    const score = SearchFiles.scoreFileCandidate(name, queryInfo, {
                        recentRank: rank, modifiedSeconds: Number(info.get_modified()),
                        priorityBonus: 24, depth: 0
                    }, baseScore);
                    if (score === null)
                        continue;
                    const file = Gio.File.new_for_uri(uri);
                    const path = file.get_path();
                    if (!path || seenPaths.has(path))
                        continue;
                    seenPaths.add(path);
                    // DocSystem caches deleted files too; validate only matching
                    // paths asynchronously before they can suppress traversal.
                    pending++;
                    try {
                        file.query_info_async('standard::type', 0, GLib.PRIORITY_LOW, cancellable, (source, result) => {
                            let fileInfo = null;
                            try {
                                fileInfo = source.query_info_finish(result);
                            }
                            catch (e) { }
                            pending--;
                            if (!this._isCurrentFileSearch(generation, cancellable))
                                return;
                            if (overBudget()) {
                                recentInfos = [];
                                scanned = true;
                            }
                            else if (fileInfo) {
                                let icon = null;
                                try {
                                    icon = info.get_gicon?.() || null;
                                }
                                catch (e) { }
                                onCandidate({ path, name, icon, score, recent: true,
                                    isDirectory: fileInfo.get_file_type() === Gio.FileType.DIRECTORY });
                            }
                            // Backpressure resumes from completion rather
                            // than spinning idle callbacks at the I/O cap.
                            if (!scanned && !this._recentScanIdleId)
                                this._recentScanIdleId = Mainloop.idle_add(scan, GLib.PRIORITY_LOW);
                            complete();
                        });
                    }
                    catch (e) {
                        pending--;
                    }
                }
                catch (e) { /* One stale recent item must not abort the query. */ }
            }
            if (index < recentInfos.length && !overBudget()) {
                if (pending < FILE_SEARCH_PROCESS_BATCH_SIZE)
                    this._recentScanIdleId = Mainloop.idle_add(scan, GLib.PRIORITY_LOW);
            }
            else {
                recentInfos = [];
                scanned = true;
                complete();
            }
            return false;
        };
        scan();
    }
    _closeEnumerator(enumerator) {
        if (!enumerator || enumerator.has_pending() ||
            this._closingFileEnumerators.has(enumerator))
            return;
        // A single FileEnumerator can be observed by normal completion, query
        // cancellation and the independent search deadline. Keep close ownership
        // idempotent so a late Gio callback cannot close the same backend twice.
        // A pending read must finish first; its callback will retry this close.
        this._closingFileEnumerators.add(enumerator);
        if (this._activeFileEnumerator === enumerator)
            this._activeFileEnumerator = null;
        // Closing a directory can involve a backend. Do not undo asynchronous
        // enumeration by issuing a synchronous close on the compositor thread.
        try {
            enumerator.close_async(GLib.PRIORITY_LOW, null, (source, result) => {
                try {
                    source.close_finish(result);
                }
                catch (e) {
                    this._closingFileEnumerators.delete(source);
                }
            });
        }
        catch (e) {
            this._closingFileEnumerators.delete(enumerator);
        }
    }
    _getPriorityFileSearchRoots() {
        let paths = [];
        let seen = new Set();
        let directoryNames = [
            'DIRECTORY_DESKTOP',
            'DIRECTORY_DOCUMENTS',
            'DIRECTORY_DOWNLOAD',
            'DIRECTORY_PICTURES',
            'DIRECTORY_MUSIC',
            'DIRECTORY_VIDEOS'
        ];
        for (let i = 0; i < directoryNames.length; i++) {
            try {
                let enumValue = GLib.UserDirectory[directoryNames[i]];
                let path = GLib.get_user_special_dir(enumValue);
                if (path && path !== HOME_DIR && !seen.has(path)) {
                    seen.add(path);
                    paths.push(path);
                }
            }
            catch (e) { }
        }
        if (!seen.has(HOME_DIR))
            paths.push(HOME_DIR);
        return paths;
    }
    _startFileSearch(query, generation) {
        let queryInfo = SearchFiles.prepareFileSearchQuery(query);
        if (queryInfo.compactLength < 2)
            return;
        let limits = SearchFiles.getFileSearchLimits(queryInfo);
        let cancellable = new Gio.Cancellable();
        this._fileSearchCancellable = cancellable;
        let startedAtMs = GLib.get_monotonic_time() / 1000;
        let candidateMap = new Map();
        let queue = [];
        let queuedPaths = new Set();
        let directoriesVisited = 0;
        let finished = false;
        let recentDone = false;
        let traversalDone = false;
        let attributes = [
            'standard::name',
            'standard::display-name',
            'standard::type',
            'standard::is-hidden',
            'time::modified'
        ].join(',');
        let overBudget = () => (GLib.get_monotonic_time() / 1000 - startedAtMs) >=
            limits.maxTimeMs;
        let pruneCandidates = () => {
            if (candidateMap.size <= limits.maxCandidates)
                return;
            let best = Array.from(candidateMap.values())
                .sort(SearchFiles.compareFileCandidates)
                .slice(0, limits.maxCandidates);
            candidateMap = new Map();
            for (let i = 0; i < best.length; i++)
                candidateMap.set(best[i].path, best[i]);
        };
        let addCandidate = (candidate) => {
            if (!candidate || !candidate.path)
                return;
            let existing = candidateMap.get(candidate.path);
            if (!existing || candidate.score > existing.score)
                candidateMap.set(candidate.path, candidate);
            if (candidateMap.size > limits.maxCandidates * 2)
                pruneCandidates();
        };
        // A folder already offered under Places is not repeated in Files.
        const topMatches = () => Array.from(candidateMap.values())
            .filter(candidate => !this._placePaths.has(candidate.path))
            .sort(SearchFiles.compareFileCandidates)
            .slice(0, MAX_FILE_RESULTS);
        this._filePreviewId = Mainloop.timeout_add(FILE_PREVIEW_MS, () => {
            this._filePreviewId = 0;
            if (!finished && this._isCurrentFileSearch(generation, cancellable) &&
                this._lastQuery === query && candidateMap.size > 0)
                this._publishFileResults(topMatches());
            return false;
        });
        let finish = () => {
            if (finished ||
                !this._isCurrentFileSearch(generation, cancellable))
                return;
            finished = true;
            if (this._fileSearchDeadlineId) {
                Lifecycle.removeSource(this._fileSearchDeadlineId);
                this._fileSearchDeadlineId = 0;
            }
            if (this._filePreviewId) {
                Lifecycle.removeSource(this._filePreviewId);
                this._filePreviewId = 0;
            }
            Lifecycle.removeSource(this._fileTraversalStartId);
            this._fileTraversalStartId = 0;
            if (this._recentScanIdleId) {
                Lifecycle.removeSource(this._recentScanIdleId);
                this._recentScanIdleId = 0;
            }
            if (this._fileProcessIdleId) {
                Lifecycle.removeSource(this._fileProcessIdleId);
                this._fileProcessIdleId = 0;
            }
            // If the deadline lands between FileInfo processing slices there is
            // no Gio operation in flight to close the enumerator for us. Release
            // it explicitly before invalidating/cancelling the search token.
            if (this._activeFileEnumerator)
                this._closeEnumerator(this._activeFileEnumerator);
            // A backend may never return its async enumerator callback. Stop
            // that work before publishing the best matches collected so far.
            this._fileSearchCancellable = null;
            cancellable.cancel();
            pruneCandidates();
            const matches = topMatches();
            if (this._lastQuery !== query)
                return;
            this._fileSearchPending = false;
            this._publishFileResults(matches);
            this._syncEmptyState();
            const activateDeferred = this._pendingActivation && matches.length > 0;
            this._pendingActivation = false;
            if (activateDeferred)
                this.activateSelected();
        };
        let enqueuePath = (path, depth, priorityBonus) => {
            if (!path || queuedPaths.has(path) ||
                queuedPaths.size >= limits.maxDirectories)
                return;
            queuedPaths.add(path);
            queue.push({
                file: Gio.File.new_for_path(path),
                depth: depth,
                priorityBonus: priorityBonus
            });
        };
        let enqueueFile = (file, depth, priorityBonus) => {
            let path = null;
            try {
                path = file.get_path();
            }
            catch (e) { }
            if (!path || queuedPaths.has(path) ||
                queuedPaths.size >= limits.maxDirectories)
                return;
            // A traversable child already has a Gio.File. Keep that object
            // instead of recreating one from its path for the queue.
            queuedPaths.add(path);
            queue.push({ file, depth, priorityBonus });
        };
        let roots = this._getPriorityFileSearchRoots();
        for (let i = 0; i < roots.length; i++) {
            enqueuePath(roots[i], 0, Math.max(0, 38 - i * 5));
        }
        // The elapsed-time checks inside callbacks cannot bound a stalled
        // filesystem backend. This timer also releases a deferred Enter when
        // no Gio callback arrives within the search budget.
        this._fileSearchDeadlineId = Mainloop.timeout_add(limits.maxTimeMs, () => {
            this._fileSearchDeadlineId = 0;
            finish();
            return false;
        });
        let processNextDirectory;
        let readBatch = (enumerator, parentFile, parentDepth, priorityBonus, parentWords) => {
            if (!this._isCurrentFileSearch(generation, cancellable)) {
                this._closeEnumerator(enumerator);
                return;
            }
            if (overBudget()) {
                this._closeEnumerator(enumerator);
                finish();
                return;
            }
            enumerator.next_files_async(FILE_SEARCH_BATCH_SIZE, GLib.PRIORITY_LOW, cancellable, (source, result) => {
                let infos;
                try {
                    infos = source.next_files_finish(result);
                }
                catch (e) {
                    this._closeEnumerator(source);
                    if (this._isCurrentFileSearch(generation, cancellable))
                        processNextDirectory();
                    return;
                }
                if (!this._isCurrentFileSearch(generation, cancellable)) {
                    this._closeEnumerator(source);
                    return;
                }
                if (!infos || infos.length === 0) {
                    this._closeEnumerator(source);
                    processNextDirectory();
                    return;
                }
                const processInfos = (startIndex) => {
                    this._fileProcessIdleId = 0;
                    if (!this._isCurrentFileSearch(generation, cancellable)) {
                        this._closeEnumerator(source);
                        return;
                    }
                    if (overBudget()) {
                        this._closeEnumerator(source);
                        finish();
                        return;
                    }
                    const deadline = GLib.get_monotonic_time() +
                        FILE_SEARCH_PROCESS_SLICE_US;
                    let processed = 0;
                    let i = startIndex;
                    while (i < infos.length &&
                        processed < FILE_SEARCH_PROCESS_BATCH_SIZE &&
                        (processed === 0 || GLib.get_monotonic_time() < deadline)) {
                        let info = infos[i++];
                        processed++;
                        let name = info.get_name();
                        if (!name)
                            continue;
                        let hidden = name.charAt(0) === '.';
                        try {
                            hidden = hidden || info.get_is_hidden();
                        }
                        catch (e) { }
                        if (hidden)
                            continue;
                        let type = info.get_file_type();
                        let childDepth = parentDepth + 1;
                        let isDirectory = type === Gio.FileType.DIRECTORY;
                        let displayName = name;
                        try {
                            displayName = info.get_display_name() || name;
                        }
                        catch (e) { }
                        // Do not materialize a Gio.File child or read ranking
                        // metadata for every nonmatching file in a directory.
                        // Only a match or a directory we will traverse needs
                        // the child object. Keep the existing score for hits.
                        let baseScore = SearchFiles.scoreFileName(displayName, queryInfo);
                        if (baseScore === null && queryInfo.words.length > 1 && parentWords.length > 0)
                            baseScore = SearchFiles.scoreFileWithParent(displayName, parentWords, queryInfo);
                        let shouldDescend = isDirectory &&
                            childDepth < limits.maxDepth &&
                            queuedPaths.size < limits.maxDirectories &&
                            !IGNORED_SEARCH_DIRS.has(name);
                        if (baseScore === null && !shouldDescend)
                            continue;
                        let child = parentFile.get_child(name);
                        let score = null;
                        if (baseScore !== null) {
                            let modifiedSeconds = 0;
                            try {
                                modifiedSeconds = Number(info.get_attribute_uint64('time::modified'));
                            }
                            catch (e) { }
                            score = SearchFiles.scoreFileCandidate(displayName, queryInfo, {
                                depth: childDepth,
                                priorityBonus: priorityBonus,
                                modifiedSeconds: modifiedSeconds
                            }, baseScore);
                        }
                        if (score !== null) {
                            let path = child.get_path();
                            if (path) {
                                addCandidate({
                                    path: path,
                                    name: displayName,
                                    isDirectory: isDirectory,
                                    // Do not allocate a native GIcon for
                                    // every enumerated entry. Recent files
                                    // retain theirs; traversal hits use the
                                    // existing generic file/folder icon.
                                    icon: null,
                                    score: score,
                                    recent: false
                                });
                            }
                        }
                        if (shouldDescend) {
                            enqueueFile(child, childDepth, Math.max(0, priorityBonus - 2));
                        }
                    }
                    if (i < infos.length && !overBudget()) {
                        this._fileProcessIdleId = Mainloop.idle_add(() => {
                            this._fileProcessIdleId = 0;
                            processInfos(i);
                            return false;
                        }, GLib.PRIORITY_LOW);
                        return;
                    }
                    if (overBudget()) {
                        this._closeEnumerator(source);
                        finish();
                    }
                    else {
                        readBatch(source, parentFile, parentDepth, priorityBonus, parentWords);
                    }
                };
                processInfos(0);
            });
        };
        processNextDirectory = () => {
            if (!this._isCurrentFileSearch(generation, cancellable))
                return;
            if (overBudget()) {
                finish();
                return;
            }
            if (queue.length === 0 || directoriesVisited >= limits.maxDirectories) {
                traversalDone = true;
                if (recentDone)
                    finish();
                return;
            }
            let item = queue.shift();
            if (!item) {
                finish();
                return;
            }
            directoriesVisited++;
            item.file.enumerate_children_async(attributes, Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, GLib.PRIORITY_LOW, cancellable, (source, result) => {
                let enumerator;
                try {
                    enumerator = source.enumerate_children_finish(result);
                }
                catch (e) {
                    if (this._isCurrentFileSearch(generation, cancellable))
                        processNextDirectory();
                    return;
                }
                if (!this._isCurrentFileSearch(generation, cancellable)) {
                    this._closeEnumerator(enumerator);
                    return;
                }
                this._activeFileEnumerator = enumerator;
                const parentWords = queryInfo.words.length > 1
                    ? SearchFiles.searchParentWords(item.file.get_path() || '')
                    : [];
                readBatch(enumerator, item.file, item.depth, item.priorityBonus, parentWords);
            });
        };
        // Keep the fast recent-only path without letting a slow mount block traversal.
        this._fileTraversalStartId = Mainloop.timeout_add(RECENT_SEARCH_HEAD_START_MS, () => {
            if (this._isCurrentFileSearch(generation, cancellable)) {
                this._fileTraversalStartId = 0;
                processNextDirectory();
            }
            return false;
        });
        this._scanRecentFiles(queryInfo, generation, cancellable, overBudget, addCandidate, () => {
            if (!this._isCurrentFileSearch(generation, cancellable))
                return;
            recentDone = true;
            if (traversalDone) {
                finish();
                return;
            }
            // Enough recent matches avoid broad filesystem traversal, even
            // if directory enumeration already started after the head start.
            if (candidateMap.size >= MAX_FILE_RESULTS ||
                (queryInfo.compactLength <= 2 && candidateMap.size >= 3)) {
                finish();
                return;
            }
            if (!this._fileTraversalStartId)
                return;
            Lifecycle.removeSource(this._fileTraversalStartId);
            this._fileTraversalStartId = 0;
            processNextDirectory();
        });
    }
    // Show or update the Files section in place. Rows for paths already shown
    // are kept (focus, hover and textures survive), new ones are created, and
    // the section stays just above the Web row.
    _publishFileResults(matches) {
        const title = _('Files');
        const existing = this._sections.get(title);
        const shown = new Map();
        if (existing)
            for (const row of existing.rows.get_children())
                if (row._overviewFilePath)
                    shown.set(row._overviewFilePath, row);
        const paths = matches.map(match => match.path);
        if (paths.length === shown.size && paths.every((path, index) => existing.rows.get_children()[index] === shown.get(path)))
            return;
        if (matches.length === 0 && !existing)
            return;
        const selected = this._selectedResult;
        const selectedRemoved = !!selected?._overviewFilePath && !paths.includes(selected._overviewFilePath);
        const focusLost = selectedRemoved && !!selected && global.stage.get_key_focus?.() === selected;
        const oldButtons = new Set(shown.values());
        this._resultButtons = this._resultButtons.filter(button => !oldButtons.has(button));
        if (matches.length === 0) {
            for (const row of oldButtons)
                this._rowStateUpdates.delete(row);
            existing.actor.destroy();
            this._sections.delete(title);
            this._usedSections.delete(title);
        }
        else {
            const rows = this._addSection(title, this._webSection);
            const count = this._resultButtons.length;
            const ordered = matches.map(match => {
                const reused = shown.get(match.path);
                if (reused) {
                    shown.delete(match.path);
                    return reused;
                }
                const row = this._makeFileRow(match);
                row._overviewFilePath = match.path;
                return row;
            });
            // _wrapRow appended new rows to the end; they are placed below.
            this._resultButtons.splice(count);
            for (const row of shown.values()) {
                this._rowStateUpdates.delete(row);
                row.destroy();
            }
            ordered.forEach((row, index) => {
                if (row.get_parent() !== rows)
                    rows.add_actor(row);
                this._placeRow(rows, row, index);
            });
            const webIndex = this._webResult ? this._resultButtons.indexOf(this._webResult) : -1;
            this._resultButtons.splice(webIndex < 0 ? this._resultButtons.length : webIndex, 0, ...ordered);
        }
        this._resultButtons.forEach((button, index) => button._overviewSearchIndex = index);
        if (selectedRemoved)
            this._selectResult(null, false);
        if (!this._selectionExplicit || selectedRemoved)
            this.resetNavigation();
        if (focusLost)
            this._focusSearchEntry();
        this._syncSeparators();
        this._syncAdaptiveHeight();
    }
    // One asynchronous read of the Trash item count per search session, and
    // only once Trash is among the results, so its icon shows full or empty
    // like the file manager's.
    _refreshTrashState() {
        if (this._destroyed || this._trashCancellable || this._trashChecked)
            return;
        this._trashChecked = true;
        const cancellable = new Gio.Cancellable();
        this._trashCancellable = cancellable;
        try {
            Gio.File.new_for_uri('trash:///').query_info_async('trash::item-count', 0, GLib.PRIORITY_LOW, cancellable, (source, result) => {
                if (this._trashCancellable !== cancellable)
                    return;
                this._trashCancellable = null;
                let full = this._trashFull;
                try {
                    full = (source.query_info_finish(result).get_attribute_uint32?.('trash::item-count') ?? 0) > 0;
                }
                catch (e) {
                    return;
                }
                if (this._destroyed || full === this._trashFull)
                    return;
                this._trashFull = full;
                this._places = null;
                const gicon = SearchPlaces.themedIcon([full ? 'user-trash-full' : 'user-trash']);
                if (this._trashIcon && gicon)
                    this._trashIcon.gicon = gicon;
            });
        }
        catch (e) {
            this._trashCancellable = null;
        }
    }
    _getPlaces() {
        this._places ??= SearchPlaces.buildPlaceCatalog(Main.placesManager.getBookmarks(), Main.placesManager.getMounts(), this._trashFull);
        return this._places;
    }
    _buildPlacesSection(query) {
        this._placePaths.clear();
        const matches = SearchPlaces.findPlaceMatches(this._getPlaces(), query);
        const wanted = new Map(matches.map(place => [place.uri, place]));
        for (const [uri, kept] of Array.from(this._placeRows)) {
            if (wanted.get(uri) !== kept.place)
                this._dropPlaceRow(uri);
        }
        if (matches.length === 0)
            return;
        const rows = this._addSection(_('Places'));
        matches.forEach((place, index) => {
            if (place.path)
                this._placePaths.add(place.path);
            if (place.uri === 'trash:///')
                this._refreshTrashState();
            let row = this._placeRows.get(place.uri)?.row;
            if (row) {
                this._registerResult(row);
            }
            else {
                row = this._makePlaceRow(place);
                this._placeRows.set(place.uri, { place, row });
            }
            this._placeRow(rows, row, index);
        });
    }
    _dropPlaceRow(uri) {
        const kept = this._placeRows.get(uri);
        if (!kept)
            return;
        this._placeRows.delete(uri);
        if (this._selectedResult === kept.row)
            this._selectResult(null, false);
        this._unregisterResult(kept.row);
        kept.row.destroy();
    }
    _makePlaceRow(place) {
        const icon = place.createIcon
            ? place.createIcon(26)
            : SearchPlaces.themedIcon([place.icon])
                ? new St.Icon({ gicon: SearchPlaces.themedIcon([place.icon]), icon_size: 26 })
                : new St.Icon({ icon_name: place.icon + '-symbolic', icon_size: 26 });
        if (place.uri === 'trash:///') {
            this._trashIcon = icon;
            icon.connect('destroy', () => { if (this._trashIcon === icon)
                this._trashIcon = null; });
        }
        const textBox = new St.BoxLayout({
            vertical: true,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 2px;'
        });
        const nameLabel = new St.Label({ text: place.name, style_class: 'cmo-result-label' });
        nameLabel.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        const pathLabel = new St.Label({ text: place.description, style_class: 'cmo-result-description' });
        pathLabel.clutter_text.set_ellipsize(Pango.EllipsizeMode.START);
        textBox.add_actor(nameLabel);
        textBox.add_actor(pathLabel);
        const open = () => { SearchActions.launchUri(place.uri); Main.overview.hide(); };
        return this._wrapRow(icon, textBox, open, this._onOpenAppContextMenu ? (actor, pointer) => {
            const items = [{ label: _('Open'), icon: 'xsi-folder-open', action: open }, null];
            if (place.path)
                items.push(...(SearchActions.localContextItems(place.path, true, false)));
            else
                items.push({ label: _('Copy address'), icon: 'xsi-edit-copy', action: () => SearchActions.copyText(place.uri) });
            this._onOpenAppContextMenu?.({ title: place.name, items }, actor, pointer);
        } : null);
    }
    _makeFileRow(fileResult) {
        let displayPath = (fileResult.path === HOME_DIR ||
            fileResult.path.startsWith(HOME_DIR + '/'))
            ? '~' + fileResult.path.slice(HOME_DIR.length)
            : fileResult.path;
        let displayName = _singleLine(fileResult.name, 240);
        let safeDisplayPath = _singleLine(displayPath, 512);
        let fileIcon;
        if (fileResult.icon) {
            fileIcon = new St.Icon({
                gicon: fileResult.icon,
                icon_size: 26
            });
        }
        else {
            // Only the few shown rows get a type icon: guessing from the name
            // is an in-memory lookup, no file is opened.
            const gicon = SearchPlaces.fileTypeIcon(fileResult.name, fileResult.isDirectory);
            fileIcon = gicon
                ? new St.Icon({ gicon, icon_size: 26 })
                : new St.Icon({
                    icon_name: fileResult.isDirectory ? 'folder-symbolic' : 'text-x-generic-symbolic',
                    icon_size: 26
                });
        }
        let textBox = new St.BoxLayout({
            vertical: true,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 2px;'
        });
        let nameLabel = new St.Label({
            text: displayName,
            style_class: 'cmo-result-label'
        });
        nameLabel.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        let pathLabel = new St.Label({
            text: safeDisplayPath,
            style_class: 'cmo-result-description'
        });
        pathLabel.clutter_text.set_ellipsize(Pango.EllipsizeMode.START);
        textBox.add_actor(nameLabel);
        textBox.add_actor(pathLabel);
        const open = () => {
            SearchActions.launchUri(Gio.File.new_for_path(fileResult.path).get_uri());
            Main.overview.hide();
        };
        const contentType = this._onOpenAppContextMenu && !fileResult.isDirectory
            ? SearchActions.contentTypeReader(fileResult.path, fileResult.name) : () => '';
        return this._wrapRow(fileIcon, textBox, open, this._onOpenAppContextMenu ? (actor, pointer) => {
            const items = [
                { label: _('Open'), icon: fileResult.isDirectory ? 'xsi-folder-open' : 'xsi-document-open', action: open }
            ];
            if (!fileResult.isDirectory) {
                const openWith = SearchActions.openWithEntries(fileResult.path, contentType());
                if (openWith.length > 1)
                    items.push({ label: _('Open with'), icon: 'xsi-view-more', submenu: openWith });
            }
            items.push(null, ...SearchActions.localContextItems(fileResult.path, fileResult.isDirectory, true));
            this._onOpenAppContextMenu?.({ title: displayName, items }, actor, pointer);
        } : null);
    }
    _buildWebSection(query) {
        const constants = Extension.constants;
        const uri = SearchActions.getWebUri(query);
        const isUrl = !!uri;
        if (!isUrl && !constants.preferences.webSearch) {
            // Typed addresses still open; plain text is never offered to the web.
            // Forget the row so _finishContentUpdate() destroys the unused
            // section instead of keeping a Web action the user turned off.
            this._forgetWebRow();
            return;
        }
        let rows = this._addSection(_('Web'));
        this._webSection = rows.get_parent();
        const engine = constants.SEARCH_ENGINES[constants.preferences.searchEngine] ?? constants.SEARCH_ENGINES.google;
        this._webUri = isUrl ? uri : engine.uri + encodeURIComponent(query);
        const label = isUrl ? _('Open %s').format(query) : _('Search for “%s” on %s').format(query, engine.name);
        if (this._webResult && this._webLabel && rows.contains(this._webResult)) {
            this._webLabel.set_text(label);
            this._registerResult(this._webResult);
            return;
        }
        this._webResult = this._createWebRow(label);
        rows.add_actor(this._webResult);
    }
    _createWebRow(label) {
        let globe = new St.Icon({
            icon_name: 'web-browser-symbolic',
            icon_size: 26
        });
        let textBox = new St.BoxLayout({
            vertical: true,
            style: 'spacing: 1px;'
        });
        let mainLabel = new St.Label({
            text: label,
            style_class: 'cmo-result-label'
        });
        mainLabel.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        this._webLabel = mainLabel;
        let subLabel = new St.Label({
            text: _('Opens in your default browser'),
            style_class: 'cmo-result-description'
        });
        subLabel.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        textBox.add_actor(mainLabel);
        textBox.add_actor(subLabel);
        return this._wrapRow(globe, textBox, () => {
            SearchActions.launchUri(this._webUri);
            Main.overview.hide();
        });
    }
    // Keyboard navigation for the vertical result list.
    focusFirst() {
        this.flushSearch();
        return this._focusResultAt(0);
    }
    focusLast() {
        this.flushSearch();
        return this._focusResultAt(this._resultButtons.length - 1);
    }
    navigateFromSearchEntry(symbol) {
        this.flushSearch();
        if (this._resultButtons.length === 0)
            return false;
        // Search keeps the real key focus in Clutter.Text so the user can
        // continue typing immediately. The first result is already the default
        // selection; therefore one Down moves to the second result instead of
        // spending a key press transferring focus from the entry to row zero.
        let index = this._selectedResult
            ? this._resultButtons.indexOf(this._selectedResult)
            : 0;
        if (index < 0)
            index = 0;
        let target = index;
        switch (symbol) {
            case Clutter.KEY_Home:
            case Clutter.KEY_KP_Home:
                target = 0;
                break;
            case Clutter.KEY_End:
            case Clutter.KEY_KP_End:
                target = this._resultButtons.length - 1;
                break;
            case Clutter.KEY_Down:
            case Clutter.KEY_KP_Down:
                target = Math.min(this._resultButtons.length - 1, index + 1);
                break;
            case Clutter.KEY_Up:
            case Clutter.KEY_KP_Up:
                target = Math.max(0, index - 1);
                break;
            case Clutter.KEY_Page_Down:
            case Clutter.KEY_KP_Page_Down:
                target = Math.min(this._resultButtons.length - 1, index + 5);
                break;
            case Clutter.KEY_Page_Up:
            case Clutter.KEY_KP_Page_Up:
                target = Math.max(0, index - 5);
                break;
            default:
                return false;
        }
        const selected = this._selectResultAt(target, false);
        this._announceSelected();
        return selected;
    }
    // Key focus stays in the search field, so a screen reader would not notice
    // which result is highlighted.
    _announceSelected() {
        const name = this._selectedResult?.accessible_name || '';
        const announced = this._announced;
        if (this.containsKeyboardFocus() || (announced?.result === this._selectedResult && announced?.name === name))
            return;
        this._announced = { result: this._selectedResult, name };
        Extension.constants.announce(this.actor, name);
    }
    hasSelection() {
        this.flushSearch();
        return !this._destroyed && !!(this._selectedResult || this._resultButtons.length);
    }
    openSelectedContextMenu() {
        this.flushSearch();
        if (this._destroyed)
            return false;
        const focused = this._resultButtons[this._getFocusedResultIndex()];
        const button = focused || this._selectedResult || this._resultButtons[0];
        if (!button?._overviewOpenContext)
            return false;
        button._overviewOpenContext();
        return true;
    }
    _getFocusedResultIndex() {
        const focused = global.stage.get_key_focus();
        return focused ? this._resultButtons.indexOf(focused) : -1;
    }
    containsKeyboardFocus() {
        return this._getFocusedResultIndex() >= 0;
    }
    resetNavigation() {
        this._selectResult(this._resultButtons[0] || null, false);
    }
    _selectResult(button, explicit) {
        if (explicit)
            this._pendingActivation = false;
        const previous = this._selectedResult;
        this._selectedResult = button;
        this._selectionExplicit = explicit;
        if (previous !== button) {
            if (previous)
                this._rowStateUpdates.get(previous)?.();
            if (button)
                this._rowStateUpdates.get(button)?.();
        }
    }
    activateSelected() {
        this.flushSearch();
        if (this._destroyed || !this._lastQuery)
            return false;
        const focused = this._resultButtons[this._getFocusedResultIndex()];
        const button = focused || this._selectedResult || this._resultButtons[0];
        if (!button?._overviewActivate)
            return false;
        // Only a typed HTTP(S) address or an explicit selection may open Web.
        const explicitlySelected = this._selectionExplicit && this._selectedResult === button;
        if (button === this._webResult && !explicitlySelected && this._webUri !== this._lastQuery) {
            this._pendingActivation = this._fileSearchPending;
            return this._pendingActivation;
        }
        this._pendingActivation = false;
        button._overviewActivate();
        return true;
    }
    handleKey(symbol) {
        this.flushSearch();
        if (this._resultButtons.length === 0)
            return false;
        let index = this._getFocusedResultIndex();
        if (symbol === Clutter.KEY_Return ||
            symbol === Clutter.KEY_KP_Enter ||
            symbol === Clutter.KEY_space) {
            return this.activateSelected();
        }
        if (index < 0) {
            if (symbol === Clutter.KEY_Up ||
                symbol === Clutter.KEY_KP_Up ||
                symbol === Clutter.KEY_Left ||
                symbol === Clutter.KEY_KP_Left ||
                symbol === Clutter.KEY_End ||
                symbol === Clutter.KEY_KP_End)
                return this.focusLast();
            if (symbol === Clutter.KEY_Down ||
                symbol === Clutter.KEY_KP_Down ||
                symbol === Clutter.KEY_Right ||
                symbol === Clutter.KEY_KP_Right ||
                symbol === Clutter.KEY_Home ||
                symbol === Clutter.KEY_KP_Home ||
                symbol === Clutter.KEY_Page_Up ||
                symbol === Clutter.KEY_KP_Page_Up ||
                symbol === Clutter.KEY_Page_Down ||
                symbol === Clutter.KEY_KP_Page_Down)
                return this.focusFirst();
            return false;
        }
        let target = index;
        switch (symbol) {
            case Clutter.KEY_Up:
            case Clutter.KEY_KP_Up:
            case Clutter.KEY_Left:
            case Clutter.KEY_KP_Left:
                // Returning false lets overview.js move focus to the search
                // field when the first result is reached.
                if (index === 0)
                    return false;
                target = index - 1;
                break;
            case Clutter.KEY_Down:
            case Clutter.KEY_KP_Down:
                if (index === this._resultButtons.length - 1) {
                    this._focusSearchEntry();
                    return true;
                }
                target = index + 1;
                break;
            case Clutter.KEY_Right:
            case Clutter.KEY_KP_Right:
                if (index === this._resultButtons.length - 1)
                    return true;
                target = index + 1;
                break;
            case Clutter.KEY_Home:
            case Clutter.KEY_KP_Home:
                target = 0;
                break;
            case Clutter.KEY_End:
            case Clutter.KEY_KP_End:
                target = this._resultButtons.length - 1;
                break;
            case Clutter.KEY_Page_Up:
            case Clutter.KEY_KP_Page_Up:
                target = Math.max(0, index - 5);
                break;
            case Clutter.KEY_Page_Down:
            case Clutter.KEY_KP_Page_Down:
                target = Math.min(this._resultButtons.length - 1, index + 5);
                break;
            default:
                return false;
        }
        return this._focusResultAt(target);
    }
    _selectResultAt(index, focusActor) {
        if (index < 0 || index >= this._resultButtons.length)
            return false;
        let button = this._resultButtons[index];
        if (!button)
            return false;
        this._selectResult(button, true);
        if (focusActor) {
            try {
                button.grab_key_focus();
            }
            catch (e) {
                global.stage.set_key_focus(button);
            }
        }
        this._cancelFocusScroll();
        this._focusScrollIdleId = Mainloop.idle_add(() => {
            this._focusScrollIdleId = 0;
            if (!this._destroyed)
                this._ensureResultVisible(button);
            return false;
        });
        return true;
    }
    _focusResultAt(index) {
        return this._selectResultAt(index, true);
    }
    _focusSearchEntry() {
        if (this._onNavigateToSearch)
            this._onNavigateToSearch();
    }
    _onResultKeyPress(button, event) {
        let symbol = event.get_key_symbol();
        let modifiers = Cinnamon.get_event_state(event);
        if (modifiers & (Clutter.ModifierType.CONTROL_MASK |
            Clutter.ModifierType.MOD1_MASK | Clutter.ModifierType.MOD4_MASK |
            Clutter.ModifierType.SUPER_MASK))
            return false;
        let openContextMenu = symbol === Clutter.KEY_Menu ||
            (symbol === Clutter.KEY_F10 &&
                (modifiers & Clutter.ModifierType.SHIFT_MASK));
        if (openContextMenu && button._overviewOpenContext) {
            button._overviewOpenContext?.();
            return true;
        }
        let handled = this.handleKey(symbol);
        if (!handled && button._overviewSearchIndex === 0) {
            if (symbol === Clutter.KEY_Up ||
                symbol === Clutter.KEY_KP_Up ||
                symbol === Clutter.KEY_Left ||
                symbol === Clutter.KEY_KP_Left) {
                this._focusSearchEntry();
                return true;
            }
        }
        return handled;
    }
    _ensureResultVisible(button) {
        try {
            let adjustment = this._scrollView
                .get_vscroll_bar()
                .get_adjustment();
            if (!adjustment)
                return;
            let [, buttonY] = button.get_transformed_position();
            let [, viewY] = this._scrollView.get_transformed_position();
            let [, buttonHeight] = button.get_transformed_size();
            let relativeTop = buttonY - viewY;
            let relativeBottom = relativeTop + buttonHeight;
            let pageSize = adjustment.page_size || this._scrollView.height;
            let margin = Extension.constants.px(12);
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
            // The scrollbar can be created lazily while async results arrive.
        }
    }
    _wrapRow(iconActor, textBox, action, contextAction = null) {
        let button = new St.Button({
            reactive: !!action,
            can_focus: !!action,
            track_hover: !!action,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            style_class: 'cmo-result'
        });
        let row = new St.BoxLayout({
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'cmo-result-content'
        });
        if (iconActor) {
            let iconBin = new St.Bin({
                // CSS pixels: pooled rows follow a change of the UI scale.
                style: 'width: 38px;',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                child: iconActor
            });
            row.add(iconBin, {
                x_fill: false,
                y_fill: false,
                x_align: St.Align.MIDDLE
            });
        }
        const descriptions = textBox ? textBox.get_children().filter(child => child.style_class?.includes('cmo-result-description')) : [];
        const labels = textBox ? textBox.get_children().filter(child => child.style_class?.includes('cmo-result-label')) : [];
        if (labels[0])
            Extension.constants.nameFromLabel(button, labels[0]);
        if (textBox) {
            // As wide as its text, a line starts beside the icon. Filled, a
            // Latin name in a right-to-left session was drawn away from it.
            for (const line of [...labels, ...descriptions])
                textBox.child_set(line, { x_fill: false, x_align: St.Align.START });
            textBox.x_expand = true;
            textBox.y_align = Clutter.ActorAlign.CENTER;
            row.add(textBox, {
                expand: true,
                x_fill: true,
                y_fill: false
            });
        }
        button.set_child(row);
        Theme.bind(button, 'result');
        for (const child of labels)
            Theme.bind(child, 'resultLabel', false, button);
        for (const child of descriptions)
            Theme.bind(child, 'description', false, button);
        if (action) {
            try {
                button.set_pivot_point(0.5, 0.5);
            }
            catch (e) { }
            let hovered = false;
            let focused = false;
            let contextMenuOpen = false;
            let lastState = '';
            let updateState = () => {
                const selected = this._selectedResult === button || contextMenuOpen;
                let active = hovered || focused || selected;
                const state = focused || selected ? 'selected' : hovered ? 'hover' : 'normal';
                if (state === lastState)
                    return;
                lastState = state;
                Theme.bind(button, 'result', state);
                for (const child of labels)
                    Theme.bind(child, 'resultLabel', false, button);
                for (const child of descriptions)
                    Theme.bind(child, 'description', false, button);
                if (active) {
                    button.add_style_pseudo_class('active');
                }
                else {
                    button.remove_style_pseudo_class('active');
                }
            };
            this._rowStateUpdates.set(button, updateState);
            button._overviewUpdateState = updateState;
            button._overviewResetState = () => {
                hovered = false;
                focused = false;
                contextMenuOpen = false;
                updateState();
            };
            const activate = () => {
                this._pendingActivation = false;
                action();
            };
            button._overviewActivate = activate;
            button.connect('clicked', activate);
            if (typeof contextAction === 'function') {
                button._overviewSetContextMenuOpen = (open) => {
                    contextMenuOpen = open;
                    updateState();
                };
                button.connect('destroy', () => { delete button._overviewSetContextMenuOpen; });
                // pointer is where a right click happened; keyboard opens
                // pass none and the menu lines up with the row's end.
                button._overviewOpenContext = (pointer = null) => {
                    this._selectResult(button, true);
                    if (this.containsKeyboardFocus())
                        this._focusResultAt(this._resultButtons.indexOf(button));
                    contextAction(button, pointer);
                };
                button.connect('button-press-event', (actor, event) => {
                    if (event.get_button() !== 3)
                        return false;
                    const [x, y] = event.get_coords();
                    button._overviewOpenContext?.([x, y]);
                    return true;
                });
            }
            button.connect('enter-event', () => {
                hovered = true;
                updateState();
            });
            button.connect('leave-event', () => {
                hovered = false;
                updateState();
            });
            button.connect('key-focus-in', () => {
                focused = true;
                this._selectResult(button, true);
                updateState();
            });
            button.connect('key-focus-out', () => {
                focused = false;
                updateState();
            });
            button._overviewSearchIndex = this._resultButtons.length;
            this._resultButtons.push(button);
            button.connect('key-press-event', (actor, event) => this._onResultKeyPress(actor, event));
        }
        return button;
    }
};
