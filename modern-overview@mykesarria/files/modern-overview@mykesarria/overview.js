"use strict";
// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
const Clutter = imports.gi.Clutter;
const Gtk = imports.gi.Gtk;
const Meta = imports.gi.Meta;
const Mainloop = imports.mainloop;
const Signals = imports.signals;
const St = imports.gi.St;
const Cinnamon = imports.gi.Cinnamon;
const GLib = imports.gi.GLib;
const Main = imports.ui.main;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const Lifecycle = Extension.lifecycle;
const Constants = Extension.constants;
const _ = Extension.constants.translate;
const WorkspacesView = Extension.workspacesView;
const { WindowPositionFlags } = Extension.workspace;
const AppGrid = Extension.appGrid;
const SearchResults = Extension.searchResults;
const ActivationController = Extension.activationController;
const OverviewBackdrop = Extension.overviewBackdrop;
const WorkspaceSwipe = Extension.workspaceSwipe;
const OverviewScene = Extension.overviewScene;
const OverviewKeyboard = Extension.overviewKeyboard;
// Workspace swipe duration. Overview visibility and view changes use their
// own tuned timings so input can reverse them without stacking transitions.
var ANIMATION_TIME = Constants.ANIMATION_TIME;
const Motion = Constants.MOTION;
const WINDOW_MOTION_SETTLE_GRACE = 120;
const VIEW_SWITCH_TIME = Motion.viewEnter;
// VIEW_SWITCH_OUT_TIME is intentionally unified with VIEW_SWITCH_TIME so both
// halves of a view cross-fade complete at the same moment, eliminating blank
// frames that occurred when the outgoing view vanished before the incoming one
// reached full opacity.  The individual viewExit constant remains in MOTION for
// other callers (e.g. workspace settle) that need the shorter duration.
const MIN_REVERSAL_TIME = 70;
// Entering Search itself can map and relayout a sizeable actor tree. Keep
// that work outside the physical inter-key gap just like result construction.
// Queries are cut far shorter; a pasted address must fit whole.
const MAX_SEARCH_ACTIVATION_LENGTH = 4096;
// Window Overview tint ("veil"). Dark themes never need it there: the
// shader-dimmed wallpaper reached at the end of the motion is the final look.
// Light themes (a shader cannot lighten) fade the light veil in once clones
// settle and out at the start of a close. Apps/Search always keep the veil.
const VEIL_REVEAL = 220;
const VEIL_HIDE = 70;
const ViewMode = {
    WORKSPACES: 'workspaces',
    APPS: 'apps',
    SEARCH: 'search'
};
var Overview = class Overview {
    constructor() {
        // Keyboard and focus state; see overviewKeyboard.js.
        this._keyboard = new OverviewKeyboard.OverviewKeyboard(this);
        // Direction of the Cinnamon 6.8 followed swipe in progress, or null.
        this._gestureShowing = null;
        // Workspace swipe state; see workspaceSwipe.js.
        this._swipe = new WorkspaceSwipe.WorkspaceSwipe(this);
        this._emptySearchId = 0;
        this._previousTemporaryInputMode = null;
        this._shellVisibility = 'hidden';
        this._closeAfterWorkspaceDrag = false;
        this._workspaceDragCloseId = 0;
        this._appDragRestoreId = 0;
        this._viewTransitionPending = false;
        this._windowEntranceFallbackId = 0;
        this._windowEntranceSignals = [];
        this._openingControlsDeferred = false;
        this._backgroundShade = null;
        // Wallpaper source and shader dim/veil of the current scene.
        this._backdrop = new OverviewBackdrop.OverviewBackdrop({
            shade: () => this._backgroundShade,
            solidWindowBackdrop: () => this._solidWindowBackdrop,
        });
        this._backgroundHasDesktopCoverage = false;
        this._solidWindowBackdrop = false;
        this._windowGroupVisibilityCaptured = false;
        this._windowGroupWasVisible = true;
        this._layoutLaterId = 0;
        this._layoutPending = false;
        this._layoutSignature = '';
        this._layoutForce = false;
        this._layoutSignals = null;
        this._viewLayout = null;
        this._searchAppMenu = null;
        this.workspacesView = null;
        // Pre-built Windows scene; see overviewScene.js.
        this._scene = new OverviewScene.OverviewScene(this, () => this._scheduleLauncherWarmup());
        this._launcherWarmId = 0;
        this._launcherWarmed = false;
        this._warmLayoutDone = false;
        this.appGrid = null;
        this.searchResultsPanel = null;
        this._searchShadow = null;
        this._switcherShadow = null;
        this._openDelayId = 0;
        try {
            this._init();
        }
        catch (error) {
            Lifecycle.destroy(this._activationController);
            Lifecycle.destroy(this._group);
            throw error;
        }
    }
    _init() {
        this._group = new St.Widget({ name: 'cmo-overview', style_class: 'cmo-overview',
            reactive: true, opacity: 0 });
        this._group._delegate = this;
        this._group.connect('style-changed', () => this._queueLayout());
        this._group.hide();
        // Cinnamon 6.8 places switchers below menus and native drag actors.
        (Main.switcherGroup ?? global.overlay_group).add_actor(this._group);
        Extension.theme.bind(this._group, 'root');
        this._buttonPressId = 0;
        this._stageKeyPressId = 0;
        this._stageTabCaptureId = 0;
        this._focusIdleId = 0;
        this._teardownIdleId = 0;
        this._teardownGeneration = 0;
        this._destroyed = false;
        this._unredirectDisabled = false;
        this.visible = false; // animating to overview, in overview, animating out
        this._shown = false; // show() and not hide()
        this._shownTemporarily = false; // showTemporarily() and not hideTemporarily()
        this._modal = false; // have a modal grab
        this.animationInProgress = false;
        this._hideInProgress = false;
        this._animationGeneration = 0;
        this._viewAnimationGeneration = 0;
        this._visibilityTimerId = 0;
        this._windowExitFallbackId = 0;
        this._panelReleasePaintId = 0;
        this._panelReleaseIdleId = 0;
        this._panelReleaseFallbackId = 0;
        this._searchViewPending = false;
        this._windowHandoffActive = false;
        this._backgroundHasDesktopCoverage = false;
        this._windowGroupVisibilityCaptured = false;
        this._windowGroupWasVisible = true;
        // _requestedViewMode survives close/open animation boundaries so a
        // requested view remains stable across interrupted transitions.
        this._requestedViewMode = ViewMode.WORKSPACES;
        this._viewMode = ViewMode.WORKSPACES;
        this._viewBeforeSearch = ViewMode.WORKSPACES;
        // Kept as compatibility flags for code outside this module.
        this.isAppGridVisible = false;
        this.isSearchVisible = false;
        this._ignoreSearchChange = false;
        this._viewSwitcher = null;
        this._workspaceViewButton = null;
        this._appsViewButton = null;
        // Key-agnostic activation state machine. Cinnamon still owns the
        // physical shortcut; this controller only sees repeated Overview
        // actions after they reach Main.overview.toggle().
        this._activationController = new ActivationController.ActivationController({
            getState: () => {
                if (!this._shown)
                    return 'closed';
                if (this._viewMode === ViewMode.APPS)
                    return 'apps';
                if (this._viewMode === ViewMode.SEARCH)
                    return 'search';
                return 'workspaces';
            },
            showWorkspaces: () => this._showView(ViewMode.WORKSPACES),
            showApps: () => this._showView(ViewMode.APPS),
            // The controller already knows this is an Overview action. Calling
            // the public hide() here would re-detect the same native key event
            // and recurse back into ActivationController.activate(). Use the
            // non-routing close path instead.
            hide: () => this._hideNow()
        });
        this._scene.connectInvalidation();
        // Warm the first opening too: build the spare once the session is quiet.
        this._scene.scheduleBuild(OverviewScene.STARTUP_DELAY);
        this._backdrop.setupWallpaper();
    }
    // The search field, view switcher and search panel outlive each opening.
    _ensureLauncher() {
        if (this.searchEntry)
            return;
        this.searchResultsPanel = new SearchResults.SearchResults(null, () => this._focusSearchEntry(), (app, sourceActor, pointer) => {
            const menu = this._searchAppMenu ??= new Extension.appContextMenu.AppContextMenuController();
            menu.open(app, sourceActor, {
                pointer,
                onKey: event => this._keyboard.typeThroughMenu(event, () => menu.close(false))
            });
        });
        this.searchResultsPanel.actor.hide();
        this._group.add_actor(this.searchResultsPanel.actor);
        // ── Search bar ────────────────────────────────────────────────────────
        this.searchEntry = new St.Entry({
            name: 'cmo-search-entry',
            style_class: 'cmo-search-entry',
            hint_text: _('Search applications, files or enter a URL…'),
            accessible_name: _('Search applications, files or enter a URL…'),
            track_hover: true,
            can_focus: true
        });
        imports.ui.cinnamonEntry.addContextMenu(this.searchEntry);
        const entry = this.searchEntry;
        entry._overviewPassDismissClick = true;
        // Key focus lands on the inner ClutterText, which ATK reports on its own.
        try {
            entry.clutter_text.get_accessible?.()?.set_name(_('Search applications, files or enter a URL…'));
        }
        catch (e) { }
        if (entry._menu) {
            Constants.manageMenuAnimations(entry._menu);
            // Its items take key focus and Cinnamon does not always return it.
            entry._menu.connect('open-state-changed', (_menu, open) => {
                if (!open && this._shown && !this._hideInProgress && this.searchEntry === entry &&
                    global.stage.get_key_focus() !== entry.clutter_text)
                    global.stage.set_key_focus(entry.clutter_text);
            });
        }
        entry.connect('destroy', () => {
            Lifecycle.destroy(entry._menu);
            delete entry._menu;
            delete entry._menuManager;
        });
        this.searchEntry.clutter_text.set_max_length(MAX_SEARCH_ACTIVATION_LENGTH);
        this.searchEntry.set_primary_icon(new St.Icon({
            icon_name: 'edit-find-symbolic',
            icon_size: 19
        }));
        this.searchEntry.clutter_text.connect('key-focus-in', () => {
            if (!this.searchEntry)
                return;
            this._keyboard._normalizeSearchCaret(false);
            try {
                this.searchEntry.clutter_text.set_cursor_visible(true);
            }
            catch (e) { }
            this.searchEntry.add_style_pseudo_class('focus');
            Extension.theme.bind(this.searchEntry, 'entry', true);
            this._searchShadow?.add_style_pseudo_class('focus');
        });
        this.searchEntry.clutter_text.connect('key-focus-out', () => {
            if (!this.searchEntry)
                return;
            try {
                this.searchEntry.clutter_text.set_cursor_visible(false);
            }
            catch (e) { }
            this._keyboard._normalizeSearchCaret(false);
            this.searchEntry.remove_style_pseudo_class('focus');
            Extension.theme.bind(this.searchEntry, 'entry', false);
            this._searchShadow?.remove_style_pseudo_class('focus');
        });
        // Keep the entry explicitly single-line and do not let an inactive
        // caret participate in Pango layout while Workspaces/DND owns focus.
        this.searchEntry.clutter_text.set_single_line_mode(true);
        this.searchEntry.clutter_text.set_line_wrap(false);
        this.searchEntry.clutter_text.set_cursor_visible(false);
        this.searchEntry.clutter_text.connect('key-press-event', this._onSearchEntryKeyPress.bind(this));
        this.searchEntry.clutter_text.connect('cursor-changed', () => this._keyboard.onCaretMoved());
        this.searchEntry.clutter_text.connect('text-changed', this._onSearchTextChanged.bind(this));
        this.searchEntry.clutter_text.connect('activate', this._onSearchActivated.bind(this));
        this._group.add_actor(this.searchEntry);
        this._searchShadow = Extension.theme.addShadow(this.searchEntry, 'entry', this._group);
        Extension.theme.bind(this.searchEntry, 'entry');
        const hint = this.searchEntry.get_hint_actor();
        if (hint) {
            hint.set_style_class_name('cmo-search-hint');
            Extension.theme.bind(hint, 'entryHint');
        }
        this._createViewSwitcher();
    }
    // ── Warm launcher ─────────────────────────────────────────────────────
    // The first opening of a session otherwise creates the search field,
    // the view switcher and, for Applications, the first page of the grid
    // with its icons (57.7 and 140.6 ms frames on the Mint 27 test machine
    // against about 11 and 16 ms afterwards). After the spare scene, while
    // Overview stays closed, build the same state the launcher keeps after
    // its first use: one piece per low-priority idle, one grid row at a time.
    _scheduleLauncherWarmup() {
        if (this._destroyed || this._launcherWarmId || this._launcherWarmed)
            return;
        this._launcherWarmId = Mainloop.idle_add(() => {
            this._launcherWarmId = 0;
            if (this._warmLauncherStep())
                this._scheduleLauncherWarmup();
            return false;
        }, GLib.PRIORITY_LOW);
    }
    // Installing or removing an application drops the prepared grid page;
    // prepare it again instead of leaving it to the next opening.
    _rewarmLauncher() {
        this._launcherWarmed = false;
        if (!this.visible)
            this._scheduleLauncherWarmup();
    }
    _cancelLauncherWarmup() {
        Lifecycle.removeSource(this._launcherWarmId);
        this._launcherWarmId = 0;
    }
    // Returns whether another step is needed.
    _warmLauncherStep() {
        if (this._destroyed || this.visible || this._shown || this._shownTemporarily ||
            this.animationInProgress || this._teardownIdleId)
            return false;
        try {
            if (!this.searchEntry) {
                this._ensureLauncher();
                return true;
            }
            if (!this.appGrid) {
                this._mountView(ViewMode.APPS);
                return true;
            }
            if (!this._warmLayoutDone) {
                // Opening lays everything out again; only the grid geometry is kept.
                this._layoutContents();
                // Closed Overview keeps no layout; the opening computes its own.
                this._viewLayout = null;
                this._layoutSignature = '';
                this._warmLayoutDone = true;
                return true;
            }
            if (this.appGrid.warmStep())
                return true;
        }
        catch (error) {
            global.logError('Modern Overview: could not prepare the launcher', error);
        }
        this._launcherWarmed = true;
        this.searchResultsPanel?.scheduleWarmup();
        return false;
    }
    init() {
        if (this._layoutSignals)
            return;
        this._layoutSignals = new imports.misc.signalManager.SignalManager();
        this._layoutSignals.connect(St.ThemeContext.get_for_stage(global.stage), 'changed', () => this._queueLayout(true));
        const settings = Gtk.Settings.get_default();
        if (settings)
            this._layoutSignals.connect(settings, 'notify::gtk-font-name', () => this._queueLayout(true));
        this._layoutSignals.connect(Main.layoutManager, 'monitors-changed', () => {
            this._backdrop.followMonitors();
            this._queueLayout();
        });
    }
    _queueLayout(force = false) {
        this._layoutForce = this._layoutForce || force;
        if (this._destroyed || !this.visible || this._hideInProgress || this._layoutLaterId)
            return;
        this._layoutLaterId = Meta.later_add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._layoutLaterId = 0;
            if (!this._destroyed && this.visible && !this._hideInProgress)
                this._layoutContents();
            return false;
        });
    }
    _layoutContents(preserveWindowOrigins = false) {
        if (!this.searchEntry || !this._viewSwitcher)
            return;
        if (this.workspacesView?.isDragInProgress()) {
            this._layoutPending = true;
            return;
        }
        this._layoutPending = false;
        const geometries = Main.layoutManager.monitors.map((_monitor, index) => this._getOverviewMonitorGeometry(index));
        const sides = [St.Side.TOP, St.Side.BOTTOM, St.Side.LEFT, St.Side.RIGHT];
        const styleGeometry = [this._group, this.searchEntry, this._viewSwitcher,
            this._workspaceViewButton, this._appsViewButton].map(actor => {
            const node = actor?.get_theme_node();
            return node ? [node.get_font().to_string(), node.get_length('spacing'),
                ...sides.map(side => node.get_padding(side)),
                ...sides.map(side => node.get_border_width(side))] : [];
        });
        const signature = JSON.stringify([global.ui_scale, global.screen_width,
            global.screen_height, Main.layoutManager.primaryIndex, geometries, styleGeometry]);
        // A fresh opening must place the new clones even with unchanged geometry.
        // Theme/font notifications force a pass because window chrome can change
        // independently of the top search field and view switcher.
        if (!preserveWindowOrigins && !this._layoutForce && signature === this._layoutSignature)
            return;
        this._layoutForce = false;
        // A monitor change can replace the outgoing workspace actor while its
        // fade is still running. Settle the current view before changing actors.
        this._viewAnimationGeneration++;
        this._viewTransitionPending = false;
        for (const mode of [ViewMode.WORKSPACES, ViewMode.APPS, ViewMode.SEARCH])
            this._resetViewActor(this._getViewActor(mode), mode === this._viewMode);
        const primary = geometries[Main.layoutManager.primaryIndex];
        const scale = Math.max(1, Number(global.ui_scale) || 1);
        // Text-bearing St actors should land on integer stage coordinates.
        // Fractional centering (notably the segmented switcher at x + 0.5)
        // makes the whole subtree sample between pixels and can soften Pango
        // glyphs even when the font itself is correctly hinted.
        const px = (value) => Math.round(value);
        const margin = Math.max(2, Math.min(24 * scale, Math.floor(Math.min(primary.width, primary.height) * 0.025)));
        const gap = Math.max(2, Math.min(10 * scale, px(primary.height * 0.015)));
        const availableWidth = Math.max(1, primary.width - margin * 2);
        Extension.theme.ensureStyles(this.searchEntry);
        Extension.theme.ensureStyles(this._viewSwitcher);
        this.searchEntry.set_height(-1);
        const entryHeight = px(Math.max(1, Math.min(primary.height * 0.24, Math.max(52 * scale, this.searchEntry.get_preferred_height(-1)[1]))));
        const entryWidth = px(Math.min(availableWidth, Math.max(480 * scale, Math.min(960 * scale, primary.width * 0.52))));
        this.searchEntry.set_position(px(primary.x + (primary.width - entryWidth) / 2), px(primary.y + margin));
        this.searchEntry.set_size(entryWidth, entryHeight);
        const buttons = [this._workspaceViewButton, this._appsViewButton];
        const switchNode = this._viewSwitcher.get_theme_node();
        const switchHeight = px(Math.max(1, Math.min(primary.height * 0.20, Math.max(32 * scale, ...buttons.map(button => button?.get_preferred_height(-1)[1] || 0)) +
            switchNode.get_padding(St.Side.TOP) + switchNode.get_padding(St.Side.BOTTOM))));
        // Keep both halves of the segmented control pixel-identical.  The old
        // code split a fractional inner width while BoxLayout also accounted
        // for the switcher's border, so one side could receive the rounding
        // pixel and make the active pill look shifted to the right.
        const switchChrome = switchNode.get_padding(St.Side.LEFT) + switchNode.get_padding(St.Side.RIGHT) +
            switchNode.get_border_width(St.Side.LEFT) + switchNode.get_border_width(St.Side.RIGHT) +
            switchNode.get_length('spacing');
        // Equal halves: the longer label decides for both.
        const labelWidth = Math.max(...buttons.map(button => button?.get_first_child()?.get_preferred_width(-1)[1] || 0));
        const requestedSwitchWidth = px(Math.min(availableWidth, Math.max(240 * scale, 2 * (labelWidth + 32 * scale) + switchChrome)));
        const laneWidth = Math.max(1, Math.floor((requestedSwitchWidth - switchChrome) / 2));
        const switchWidth = px(Math.min(availableWidth, laneWidth * 2 + switchChrome));
        this._viewSwitcher.set_position(px(primary.x + (primary.width - switchWidth) / 2), px(primary.y + margin + entryHeight + gap));
        this._viewSwitcher.set_size(switchWidth, switchHeight);
        for (const button of buttons)
            button?.set_width(laneWidth);
        const contentTop = px(Math.min(primary.height - 1, margin + entryHeight + gap + switchHeight + gap));
        const contentHeight = Math.max(1, px(primary.height - contentTop - margin));
        this._viewLayout = { geometries, primary, scale, margin, availableWidth, contentTop, contentHeight };
        this._layoutView(ViewMode.APPS);
        this._layoutView(ViewMode.SEARCH);
        this._group.set_size(global.screen_width, global.screen_height);
        this._background?.set_size(global.screen_width, global.screen_height);
        this._backgroundShade?.set_size(global.screen_width, global.screen_height);
        this._coverPane?.set_size(global.screen_width, global.screen_height);
        const focus = global.stage.get_key_focus();
        this._layoutView(ViewMode.WORKSPACES, preserveWindowOrigins);
        if (focus && !focus.is_finalized())
            global.stage.set_key_focus(focus);
        else if (this._shown)
            this._keyboard._focusCurrentView();
        this._layoutSignature = signature;
    }
    _layoutView(mode, preserveWindowOrigins = false) {
        if (!this._viewLayout)
            return;
        const { geometries, primary, scale, margin, availableWidth, contentTop, contentHeight } = this._viewLayout;
        const view = this._getViewActor(mode);
        if (!view)
            return;
        if (mode === ViewMode.APPS && this.appGrid) {
            const width = Math.round(Math.min(availableWidth, 1760 * scale));
            view.set_position(Math.round(primary.x + (primary.width - width) / 2), Math.round(primary.y + contentTop));
            view.set_size(width, contentHeight);
            this.appGrid.setAvailWidth(width);
        }
        else if (mode === ViewMode.SEARCH && this.searchResultsPanel) {
            const width = Math.round(Math.min(availableWidth, Math.max(640 * scale, Math.min(1040 * scale, primary.width * 0.58))));
            view.set_position(Math.round(primary.x + (primary.width - width) / 2), Math.round(primary.y + contentTop));
            view.set_width(width);
            this.searchResultsPanel.setAvailableSize(width, contentHeight);
        }
        else if (mode === ViewMode.WORKSPACES && this.workspacesView) {
            if (this.workspacesView._workspaces[0]?._monitors.length !== geometries.length) {
                this.workspacesView.destroy();
                this.workspacesView = null;
                this._mountView(mode);
            }
            const workspaceView = this.workspacesView;
            if (!workspaceView)
                return;
            this.cancelWorkspaceSwipe();
            workspaceView.setGeometry(primary.x, primary.y + contentTop, primary.width, contentHeight, 0);
            // On a fresh windowed opening, showing animates clones from their
            // desktop frames. On a tab switch, the clones start at their slots.
            const keepWindowOrigins = preserveWindowOrigins ||
                (this.animationInProgress && !this._hideInProgress &&
                    this._windowHandoffActive && this._viewMode === ViewMode.WORKSPACES);
            for (const workspace of workspaceView._workspaces) {
                workspace._monitors.forEach((monitor, index) => {
                    const geometry = geometries[index];
                    const top = index === Main.layoutManager.primaryIndex ? contentTop : margin;
                    const previous = [monitor._x, monitor._y, monitor._width, monitor._height].join();
                    monitor.setGeometry(geometry.x, geometry.y + top, geometry.width, Math.max(1, geometry.height - top - margin), Math.min(geometry.width, geometry.height) * 0.03);
                    if (!keepWindowOrigins)
                        monitor.positionWindows(0);
                    // The screen changed while the previews were travelling:
                    // go on to the slots of the new one.
                    else if (!preserveWindowOrigins &&
                        previous !== [monitor._x, monitor._y, monitor._width, monitor._height].join())
                        monitor.positionWindows(WindowPositionFlags.INITIAL | WindowPositionFlags.ANIMATE);
                    monitor._updateEmptyPlaceholder();
                });
            }
            workspaceView._updateWorkspaceActors(false);
            workspaceView.actor.visible = this._viewMode === ViewMode.WORKSPACES;
        }
    }
    _connectWorkspaceLayout() {
        this.workspacesView?.connect('workspace-drag-ended', (_view, draggable) => {
            if (this._layoutPending)
                this._queueLayout();
            if (this._destroyed || !this._closeAfterWorkspaceDrag || this._workspaceDragCloseId)
                return;
            // Snap-back can finish while native DND still waits for button release.
            let attempts = 0;
            const closeAfterRelease = () => {
                if (this._destroyed || !this._shown) {
                    this._workspaceDragCloseId = 0;
                    return false;
                }
                if (draggable?._eventsGrabbed && ++attempts < 64)
                    return true;
                this._workspaceDragCloseId = 0;
                this._hideNow();
                return false;
            };
            this._workspaceDragCloseId = Mainloop.idle_add(() => {
                if (closeAfterRelease())
                    this._workspaceDragCloseId = Mainloop.timeout_add(32, closeAfterRelease);
                return false;
            });
        });
    }
    // Pointer and touchpad workspace swipes live in workspaceSwipe.js; these
    // are the entry points the Windows view, the bridge and workspaces call.
    setScrollAdjustment(adjustment, direction) {
        this._swipe.setAdjustment(adjustment, direction);
    }
    cancelWorkspaceSwipe() {
        this._swipe.cancel();
    }
    beginWorkspaceSwipe(event, trustedSurface = false) {
        return this._swipe.begin(event, trustedSurface);
    }
    workspaceScrollBegin() {
        return this._swipe.scrollBegin();
    }
    workspaceScrollUpdate(progress) {
        this._swipe.scrollUpdate(progress);
    }
    workspaceScrollEnd(target, _duration) {
        this._swipe.scrollEnd(target, _duration);
    }
    _onButtonPress(actor, event) {
        // A pointer action abandons an unfinished keyboard composition.
        this._keyboard._setComposePending(false);
        return this.beginWorkspaceSwipe(event, false);
    }
    // Keyboard and focus live in overviewKeyboard.js; these entry points are
    // the handlers connected on Overview actors and the calls other modules
    // and the regressions make on the Overview.
    _focusSearchEntry() { return this._keyboard._focusSearchEntry(); }
    _onStageKeyPress(actor, event) { return this._keyboard._onStageKeyPress(actor, event); }
    _onStageCapturedKeyEvent(actor, event) { return this._keyboard._onStageCapturedKeyEvent(actor, event); }
    _onSearchEntryKeyPress(actor, event) { return this._keyboard._onSearchEntryKeyPress(actor, event); }
    _focusWorkspacesView(boundary = null) { return this._keyboard._focusWorkspacesView(boundary); }
    _escapeCurrentSurface() { return this._keyboard._escapeCurrentSurface(); }
    _getWorkspacesActor() { return this._keyboard._getWorkspacesActor(); }
    _notifyExternalState() {
        this.emit('state-changed');
    }
    //// Public methods ////
    show() {
        if (this._activationController)
            this._activationController.cancel();
        this._showView(ViewMode.WORKSPACES);
    }
    showWorkspaces() {
        if (this._activationController)
            this._activationController.cancel();
        this._showView(ViewMode.WORKSPACES);
    }
    // Do not open the Modern Overview on top of the Cinnamon Expo (another
    // full-screen window management surface). Expo manages its own modal
    // grab; a competing pushModal from Overview would fight for input
    // ownership and can leave both surfaces in an inconsistent state.
    // A session without a monitor (lid closed, cable out) has no place for it.
    _cannotShow() {
        // The lock screen of Cinnamon 6.8 lives in this process: opening now
        // would take the keyboard from its password entry.
        return this._destroyed || !!Main.expo?.visible || !!Main.screensaverController?.active ||
            !Main.layoutManager.primaryMonitor;
    }
    _showView(mode, delayed = false) {
        if (this._cannotShow()) {
            Lifecycle.removeSource(this._openDelayId);
            this._openDelayId = 0;
            return;
        }
        this._cancelWorkspaceDragClose();
        // The delay is meant for pointer activation (hot corner, panel). A key
        // press is a deliberate request, so the shortcut always opens at once.
        if (!delayed && !this.visible && !this._shown && Constants.preferences.openingDelay > 0 &&
            !this._currentEventIsKey()) {
            this._requestedViewMode = mode;
            if (!this._openDelayId)
                this._openDelayId = Mainloop.timeout_add(Constants.preferences.openingDelay, () => {
                    this._openDelayId = 0;
                    this._showView(this._requestedViewMode, true);
                    return false;
                });
            return;
        }
        if (this._openDelayId) {
            Lifecycle.removeSource(this._openDelayId);
            this._openDelayId = 0;
        }
        this._requestedViewMode = mode;
        let wasShown = this._shown;
        if (!wasShown) {
            let hadModal = this._modal;
            if (!hadModal && !this._pushModal())
                return;
            this._modal = true;
            this._shown = true;
            if (this._buttonPressId === 0) {
                this._buttonPressId = this._group.connect('button-press-event', this._onButtonPress.bind(this));
            }
        }
        // A show request received during a close reverses the same opacity
        // transition in place. Check this
        // before the ordinary already-shown branch; otherwise showAppGrid()
        // would change only the child view while the parent kept fading out.
        if (this.visible && this._hideInProgress) {
            this._reverseHideToVisible(mode);
            return;
        }
        if (wasShown) {
            // A view request during the opening animation changes only the
            // destination. It must never start another visibility animation.
            this._setBaseView(mode, true);
            return;
        }
        if (this.visible) {
            this._setBaseView(mode, true);
            return;
        }
        this._animateVisible();
    }
    _nonWindowAnimationDuration(opening) {
        if (this._viewMode === ViewMode.WORKSPACES && !this._hasActiveWindowScene())
            return opening ? Motion.overviewEmptyEnter : Motion.overviewEmptyExit;
        return opening ? Motion.overviewEnter : Motion.overviewExit;
    }
    _hasActiveWindowScene(mode = this._viewMode) {
        if (!this.workspacesView || mode !== ViewMode.WORKSPACES)
            return false;
        try {
            const workspace = this.workspacesView.getActiveWorkspace();
            return !!workspace && !workspace.isEmpty();
        }
        catch (e) {
            return false;
        }
    }
    _cancelVisibilityTimer() {
        for (const { emitter, id } of this._windowEntranceSignals)
            Lifecycle.disconnect(emitter, id);
        this._windowEntranceSignals = [];
        if (this._windowEntranceFallbackId) {
            Lifecycle.removeSource(this._windowEntranceFallbackId);
            this._windowEntranceFallbackId = 0;
        }
        if (this._visibilityTimerId) {
            Mainloop.source_remove(this._visibilityTimerId);
            this._visibilityTimerId = 0;
        }
        if (this._windowExitFallbackId) {
            Mainloop.source_remove(this._windowExitFallbackId);
            this._windowExitFallbackId = 0;
        }
    }
    _windowMotionSettleTimeout() {
        let remaining = 0;
        for (const workspace of this.workspacesView?._workspaces || [])
            for (const monitor of workspace._monitors)
                for (const clone of monitor._windows) {
                    if (clone._destroyed)
                        continue;
                    for (const name of ['translation-x', 'translation-y', 'scale-x', 'scale-y', 'opacity']) {
                        const transition = clone.actor.get_transition(name);
                        if (transition)
                            remaining = Math.max(remaining, transition.get_duration() - transition.get_elapsed_time());
                    }
                }
        // Native timelines already include Cinnamon's animation factor.
        return Math.ceil(Math.max(0, remaining)) + WINDOW_MOTION_SETTLE_GRACE;
    }
    _waitForWindowEntrance(generation, onComplete) {
        const pending = new Set();
        for (const workspace of this.workspacesView?._workspaces || [])
            for (const monitor of workspace._monitors)
                for (const clone of monitor._windows)
                    if (!clone._destroyed && clone._positionAnimating)
                        pending.add(clone);
        if (pending.size === 0) {
            onComplete();
            return;
        }
        let finished = false;
        const finish = () => {
            if (finished || this._destroyed || generation !== this._animationGeneration)
                return;
            finished = true;
            this._cancelVisibilityTimer();
            onComplete();
        };
        for (const clone of pending) {
            const settled = () => {
                if (pending.delete(clone) && pending.size === 0)
                    finish();
            };
            // A preview may go because its whole view does (a monitor was
            // unplugged). Let that destruction end before the opening does.
            const destroyed = () => {
                if (!pending.delete(clone) || pending.size > 0)
                    return;
                Lifecycle.removeSource(this._windowEntranceFallbackId);
                this._windowEntranceFallbackId = Mainloop.idle_add(() => {
                    this._windowEntranceFallbackId = 0;
                    finish();
                    return false;
                });
            };
            this._windowEntranceSignals.push({ emitter: clone, id: clone.connect('position-settled', settled) }, { emitter: clone.actor, id: clone.actor.connect('destroy', destroyed) });
        }
        // Missing/cancelled callbacks must not keep the opening input cover
        // forever. Use the same bounded motion grace as the exit barrier.
        this._windowEntranceFallbackId = Mainloop.timeout_add(this._windowMotionSettleTimeout(), () => {
            this._windowEntranceFallbackId = 0;
            finish();
            return false;
        });
    }
    _cancelPanelReleaseBarrier() {
        if (this._panelReleasePaintId) {
            Lifecycle.disconnect(global.stage, this._panelReleasePaintId);
            this._panelReleasePaintId = 0;
        }
        if (this._panelReleaseIdleId) {
            Lifecycle.removeSource(this._panelReleaseIdleId);
            this._panelReleaseIdleId = 0;
        }
        if (this._panelReleaseFallbackId) {
            Lifecycle.removeSource(this._panelReleaseFallbackId);
            this._panelReleaseFallbackId = 0;
        }
    }
    _emitShowing() {
        this._shellVisibility = 'showing';
        this.emit('showing');
    }
    _emitHiding() {
        if (this._shellVisibility === 'showing') {
            this._shellVisibility = 'hiding';
            this.emit('hiding');
        }
    }
    _emitHidden() {
        if (this._shellVisibility === 'hiding') {
            this._shellVisibility = 'hidden';
            this.emit('hidden');
        }
    }
    _completePanelRelease(generation) {
        if (generation !== this._animationGeneration || this._destroyed ||
            this._shown || this._shownTemporarily)
            return;
        this._cancelPanelReleaseBarrier();
        // Normal closing waits until the window group has painted before restoring unredirect.
        this._restoreShellAfterClose();
        if (!this._destroyed)
            this._scheduleDeferredTeardown();
    }
    _restoreShellAfterClose() {
        if (this._unredirectDisabled) {
            try {
                if (typeof Meta.enable_unredirect_for_display === 'function')
                    Meta.enable_unredirect_for_display(global.display);
            }
            catch (e) { }
            this._unredirectDisabled = false;
        }
        try {
            Main.panelManager.leaveOverviewMode();
        }
        catch (e) { }
        try {
            this._syncInputMode();
        }
        catch (e) { }
        try {
            Main.layoutManager.updateChrome?.();
        }
        catch (e) { }
        this._emitHidden();
    }
    _releasePanelAfterDesktopFrame(generation) {
        this._cancelPanelReleaseBarrier();
        // Auto-hide/intellihide panels should not restart their own slide state
        // in the same compositor frame that removes the final Overview scene.
        // after-paint is refresh-rate independent (unlike a hard-coded 17 ms).
        // The timeout is only a safety net for an unmapped/stalled stage.
        try {
            this._panelReleasePaintId = global.stage.connect('after-paint', () => {
                Lifecycle.disconnect(global.stage, this._panelReleasePaintId);
                this._panelReleasePaintId = 0;
                // Muffin drops a plain redraw asked for inside this signal: a
                // panel hidden here stayed painted over a fullscreen window
                // until something else moved. Release right after the frame.
                this._panelReleaseIdleId = Mainloop.idle_add(() => {
                    this._panelReleaseIdleId = 0;
                    this._completePanelRelease(generation);
                    return false;
                }, GLib.PRIORITY_HIGH);
            });
            global.stage.queue_redraw();
        }
        catch (e) {
            this._panelReleasePaintId = 0;
        }
        // Safety net for an unmapped or stalled stage. Elapsed time cannot
        // prove that a compositor frame painted; the after-paint signal above
        // is the normal path that provides that ordering.
        this._panelReleaseFallbackId = Mainloop.timeout_add(80, () => {
            this._panelReleaseFallbackId = 0;
            this._completePanelRelease(generation);
            return false;
        });
    }
    _cancelSearchViewEntrance() {
        this._searchViewPending = false;
    }
    _queueSearchViewEntrance() {
        if (this._destroyed || !this.searchEntry || !this.searchResultsPanel)
            return;
        if (!this._searchViewPending) {
            this._viewBeforeSearch = this._viewMode === ViewMode.APPS
                ? ViewMode.APPS
                : ViewMode.WORKSPACES;
        }
        this._searchViewPending = true;
        // The first printable key is also the last frame in which Window
        // Overview may paint its labels/borders. Suppress overlay chrome
        // immediately while Clutter.Text keeps accepting the rest of the
        // typing burst. The window actors themselves stay mapped until the
        // first synchronous result pass is ready.
        if (this._viewBeforeSearch === ViewMode.WORKSPACES && this.workspacesView)
            this.workspacesView.setWindowOverlaysSuppressed(true);
    }
    _commitSearchViewEntrance(expectedText = null) {
        if (!this._searchViewPending || this._destroyed || !this._shown ||
            this._hideInProgress || !this.searchEntry)
            return;
        const currentText = this.searchEntry.get_text();
        if (!currentText || (expectedText !== null && currentText !== expectedText))
            return;
        this._searchViewPending = false;
        if (this._viewMode !== ViewMode.SEARCH)
            this._applyViewMode(ViewMode.SEARCH, true);
    }
    _flushSearchViewEntrance() {
        if (!this._searchViewPending || this._destroyed || !this.searchEntry ||
            !this.searchResultsPanel || !this.searchEntry.get_text())
            return;
        // Explicit navigation/activation is stronger intent than the debounce.
        // Build the latest rows synchronously; queueSearch's readiness callback
        // commits Search in the same turn once sizing/navigation are complete.
        this.searchResultsPanel.flushSearch();
        if (this._searchViewPending &&
            this.searchResultsPanel._lastQuery === this.searchEntry.get_text())
            this._commitSearchViewEntrance(this.searchEntry.get_text());
    }
    _startVisibilityTransition(targetOpacity, baseDuration, mode, hiding, onComplete, preserveDesktopHandoff = false) {
        this._animationGeneration++;
        let generation = this._animationGeneration;
        this._cancelVisibilityTimer();
        Lifecycle.removeTransitions(this._group);
        // The root actor is only a container. Fading it mixes the cloned
        // wallpaper, Overview windows/chrome and the live desktop underneath
        // into one compositor crossfade. With a maximized/full-screen window
        // that leaves the real window visible behind its moving clone and is
        // perceived as a flash/ghost. Keep the root opaque and animate the
        // visual background layer that actually owns the transition.
        this._group.opacity = 255;
        this.animationInProgress = true;
        this._hideInProgress = !!hiding;
        this._notifyExternalState();
        const duration = Main.animations_enabled && Constants.preferences.animations ? Math.max(0, baseDuration) : 0;
        const completionTime = Constants.animationTime(duration);
        if (preserveDesktopHandoff) {
            // Window Overview replaces the live desktop with an equivalent
            // scene in one mapped frame: opaque wallpaper + clones still at
            // their desktop geometry. The tint then fades in/out while clones
            // move, so the real window can never bleed through underneath.
            if (this._background) {
                Lifecycle.removeTransitions(this._background);
                this._background.opacity = 255;
            }
            const closing = targetOpacity === 0;
            const tintDelay = closing && duration > 0
                ? Math.min(Motion.overviewWindowBackdropExitDelay, duration)
                : 0;
            const activeWorkspace = !closing ? this.workspacesView?.getActiveWorkspace() : null;
            // Minimized previews start over the desktop, so the tint can be set before they grow.
            const staticTint = activeWorkspace?._monitors.every(monitor => monitor._windows.every(clone => clone.metaWindow.minimized));
            if (this._backdrop.dimActors.length && !this._solidWindowBackdrop && duration > 0) {
                // GNOME-style: no translucent full-screen layer while clones
                // move. The wallpaper darkens in its own shader (free), and the
                // theme tint is only present while the scene is static. Full
                // redraws on multi-output X11 have room for very few layers.
                const veilTime = Math.min(VEIL_HIDE, duration);
                const veiled = (Number(this._backgroundShade?.opacity) || 0) > 0;
                if (closing) {
                    // Hand a remaining tint over to the shader dim, then brighten back
                    // to the live wallpaper as the clones land.
                    this._backdrop.veilPending = false;
                    this._backdrop.dimOnly = false;
                    if (veiled)
                        this._backdrop.animateVeil(0, veilTime, Clutter.AnimationMode.EASE_OUT_QUAD, () => this._backdrop.animateDim(0, duration - veilTime, Motion.overviewWindowExitBackdropMode));
                    else
                        this._backdrop.animateDim(0, duration, Motion.overviewWindowExitBackdropMode);
                }
                else {
                    this._backdrop.veilPending = this._backdrop.windowsVeiled();
                    this._backdrop.dimOnly = !this._backdrop.veilPending;
                    if (veiled)
                        this._backdrop.animateVeil(0, veilTime, Clutter.AnimationMode.EASE_OUT_QUAD);
                    else
                        this._backdrop.animateDim(1, staticTint ? 0 : duration, Motion.overviewWindowEnterMode);
                }
            }
            else if (!this._solidWindowBackdrop) {
                this._animateOpacityActor(this._backgroundShade, closing ? 0 : 255, staticTint ? 0 : duration - tintDelay, closing ? Motion.overviewWindowExitBackdropMode : Motion.overviewWindowEnterMode, true, tintDelay);
            }
        }
        else if (this._viewMode === ViewMode.WORKSPACES) {
            // A static backdrop keeps the empty workspace animation from damaging both monitors.
            this._backdrop.settleBackdrop(this._backdrop.staticBackdropVeiled());
            Lifecycle.removeTransitions(this._background);
            Lifecycle.removeTransitions(this._backgroundShade);
            if (this._background)
                this._background.opacity = 255;
            // The shader dim alone is the dark backdrop; tinting over it darkened twice.
            if (this._backgroundShade)
                this._backgroundShade.opacity = this._backdrop.dimOnly ? 0 : 255;
        }
        else {
            // Apps and Search fade their wallpaper and backdrop together, using
            // the same backdrop as Windows so switching views keeps the tone.
            this._backdrop.settleBackdrop(this._backdrop.staticBackdropVeiled());
            if (this._launcherBackdropSolid()) {
                Lifecycle.removeTransitions(this._background);
                if (this._background)
                    this._background.opacity = 255;
            }
            else {
                this._animateBackgroundScene(targetOpacity, duration, targetOpacity > 0 ? Motion.overviewEmptyEnterMode : mode, true);
            }
        }
        if (completionTime === 0) {
            if (preserveDesktopHandoff && targetOpacity > 0 && this._backdrop.dimActors.length && !this._solidWindowBackdrop)
                this._backdrop.settleBackdrop(this._backdrop.windowsVeiled());
            else if (preserveDesktopHandoff && this._backgroundShade && !this._solidWindowBackdrop)
                this._backgroundShade.opacity = targetOpacity > 0 ? 255 : 0;
            if (!preserveDesktopHandoff && this._viewMode !== ViewMode.WORKSPACES && this._background)
                this._background.opacity = targetOpacity;
            onComplete(generation);
            return;
        }
        // This deadline covers foreground/background timing. A windowed
        // opening additionally awaits clone callbacks before releasing input.
        this._visibilityTimerId = Mainloop.timeout_add(completionTime, () => {
            this._visibilityTimerId = 0;
            if (generation !== this._animationGeneration)
                return false;
            if (!hiding && preserveDesktopHandoff)
                this._waitForWindowEntrance(generation, () => onComplete(generation));
            else
                onComplete(generation);
            return false;
        });
    }
    _reverseHideToVisible(mode) {
        try {
            this._requestedViewMode = mode;
            Main.panelManager.enterOverviewMode();
            if (this._coverPane) {
                this._coverPane.raise_top();
                this._coverPane.show();
            }
            // A close from the Windows view may already be returning clones to
            // their desktop geometry. Cancel that leave state before changing the
            // destination so a rapid reopen never inherits half-finished windows.
            if (this.workspacesView)
                this.workspacesView.cancelHide();
            const previousMode = this._viewMode;
            const previousActor = this._getViewActor(mode);
            const previousViewOpacity = previousMode === mode && previousActor
                ? Number(previousActor.opacity) : 0;
            const previousViewOffset = previousMode === mode && previousActor
                ? Number(previousActor.translation_y) : 0;
            this._setBaseView(mode, false);
            const requestedActor = this._getViewActor(mode);
            const windowHandoff = this._hasActiveWindowScene(mode);
            this._windowHandoffActive = windowHandoff;
            this.workspacesView?.setWindowHandoffPreviews(windowHandoff);
            if (mode !== ViewMode.WORKSPACES && requestedActor) {
                requestedActor.opacity = isFinite(previousViewOpacity)
                    ? Math.max(0, Math.min(255, previousViewOpacity)) : 0;
                requestedActor.translation_y = isFinite(previousViewOffset)
                    ? previousViewOffset : 0;
            }
            // If a non-window close is reversed into Windows, establish opaque
            // wallpaper coverage before clones start moving. This is deliberately
            // synchronous: allowing the live desktop to remain visible under a
            // moving full-screen clone recreates the ghost this handoff avoids.
            if (windowHandoff && this._background) {
                Lifecycle.removeTransitions(this._background);
                this._background.opacity = 255;
                this._prepareWindowBackdrop();
                // A late close reversal can leave the tint nearly transparent.
                // Restore the protected baseline before moving clones inward.
                if (this._backgroundShade && !this._backdrop.dimActors.length)
                    this._backgroundShade.opacity = Math.max(Number(this._backgroundShade.opacity) || 0, Motion.overviewWindowBackdropInitialOpacity);
            }
            this._emitShowing();
            if (this._destroyed)
                return;
            this._restoreForegroundAfterHideReversal(windowHandoff);
            const showDuration = windowHandoff
                ? Motion.overviewWindowEnter
                : this._nonWindowAnimationDuration(true);
            // Changing destination while a windowed close is fading the shade can
            // leave it partially transparent. A launcher/search reopen has no
            // moving clones, so finish restoring that tint in parallel with its
            // ordinary background fade rather than snapping it.
            const shadeOpacity = Number(this._backgroundShade?.opacity);
            if (mode !== ViewMode.WORKSPACES && this._backgroundShade &&
                isFinite(shadeOpacity) && shadeOpacity < 255)
                this._animateBackdrop(255, showDuration, Motion.overviewEnterMode);
            this._startVisibilityTransition(255, showDuration, Motion.overviewEnterMode, false, (generation) => this._showDone(generation), windowHandoff);
        }
        catch (error) {
            this._shown = false;
            this._shownTemporarily = false;
            this._emitHiding();
            this._hideDone(++this._animationGeneration);
            this._completePanelRelease(this._animationGeneration);
            this._flushDeferredTeardown();
            throw error;
        }
    }
    _animateOpacityActor(actor, targetOpacity, baseDuration, mode, preserveDuration = false, delay = 0) {
        if (!actor)
            return;
        Lifecycle.removeTransitions(actor);
        let currentOpacity = Number(actor.opacity);
        if (!isFinite(currentOpacity))
            currentOpacity = targetOpacity === 0 ? 255 : 0;
        const remaining = Math.abs(targetOpacity - currentOpacity) / 255;
        if (remaining <= 0 || !Main.animations_enabled || !Constants.preferences.animations || baseDuration <= 0) {
            actor.opacity = targetOpacity;
            return;
        }
        Constants.ease(actor, {
            opacity: targetOpacity,
            duration: preserveDuration ? baseDuration : Math.max(MIN_REVERSAL_TIME, Math.round(baseDuration * Math.max(0.22, remaining))),
            delay: delay,
            mode: mode
        });
    }
    _animateBackdrop(targetOpacity, baseDuration, mode, preserveDuration = false) {
        this._animateOpacityActor(this._backgroundShade, targetOpacity, baseDuration, mode, preserveDuration);
    }
    _animateBackgroundScene(targetOpacity, baseDuration, mode, preserveDuration = false) {
        this._animateOpacityActor(this._background, targetOpacity, baseDuration, mode, preserveDuration);
    }
    // Each shadow stays directly below its control: above the views and the
    // results card.
    _restackShadows() {
        for (const [shadow, control] of [[this._searchShadow, this.searchEntry],
            [this._switcherShadow, this._viewSwitcher]]) {
            if (shadow && control && !shadow.is_finalized?.() && shadow.get_parent() === this._group)
                this._group.set_child_below_sibling(shadow, control);
        }
    }
    _stageForegroundEntrance(deferForWindows = false) {
        const chromeActors = [this.searchEntry, this._viewSwitcher];
        const activeActor = this._getViewActor(this._viewMode);
        const viewActors = this._viewMode === ViewMode.WORKSPACES ? [] : [activeActor];
        for (const actor of chromeActors) {
            if (!actor)
                continue;
            Lifecycle.removeTransitions(actor);
            actor.translation_y = Constants.px(deferForWindows ? 4 : 6);
            actor.opacity = 0;
        }
        for (const actor of viewActors) {
            if (!actor)
                continue;
            Lifecycle.removeTransitions(actor);
            actor.translation_y = Constants.px(6);
            actor.opacity = 0;
        }
    }
    _revealOpeningControls() {
        if (!this._openingControlsDeferred)
            return;
        this._openingControlsDeferred = false;
        for (const actor of [this.searchEntry, this._viewSwitcher]) {
            if (!actor)
                continue;
            try {
                Constants.ease(actor, {
                    opacity: 255,
                    translation_y: 0,
                    duration: Motion.overviewChromeEnter,
                    mode: Motion.enterMode
                });
            }
            catch (_error) {
                actor.translation_y = 0;
                actor.opacity = 255;
            }
        }
    }
    _animateForegroundEntrance(deferForWindows = false) {
        // Workspace previews own their motion. A group tween would also damage empty monitors.
        const chromeActors = [this.searchEntry, this._viewSwitcher];
        const activeActor = this._getViewActor(this._viewMode);
        const viewActors = this._viewMode === ViewMode.WORKSPACES ? [] : [activeActor];
        for (const actor of chromeActors) {
            if (!actor)
                continue;
            try {
                actor.remove_all_transitions();
                // Cinnamon's Actor.ease supports a native delay. Schedule the
                // reveal with the moving clones instead of waking the JS main
                // loop midway through the opening handoff.
                Constants.ease(actor, {
                    opacity: 255,
                    translation_y: 0,
                    delay: deferForWindows ? Motion.overviewChromeDelay : 0,
                    duration: deferForWindows ? Motion.overviewChromeEnter : this._nonWindowAnimationDuration(true),
                    mode: deferForWindows ? Motion.enterMode : Motion.overviewEmptyEnterMode
                });
            }
            catch (e) {
                actor.translation_y = 0;
                actor.opacity = 255;
            }
        }
        for (const actor of viewActors) {
            if (!actor)
                continue;
            try {
                actor.remove_all_transitions();
                Constants.ease(actor, {
                    opacity: 255,
                    translation_y: 0,
                    duration: this._nonWindowAnimationDuration(true),
                    mode: deferForWindows ? Motion.enterMode : Motion.overviewEmptyEnterMode
                });
            }
            catch (e) {
                actor.translation_y = 0;
                actor.opacity = 255;
            }
        }
    }
    _animateForegroundExit(windowHandoff = false) {
        const actors = [this.searchEntry, this._viewSwitcher];
        const activeActor = this._getViewActor(this._viewMode);
        if (activeActor && this._viewMode !== ViewMode.WORKSPACES)
            actors.push(activeActor);
        for (const actor of actors) {
            if (!actor)
                continue;
            try {
                actor.remove_all_transitions();
                Constants.ease(actor, {
                    opacity: 0,
                    translation_y: Constants.px(4),
                    duration: windowHandoff ? Motion.overviewChromeEnter : this._nonWindowAnimationDuration(false),
                    mode: Motion.overviewExitMode
                });
            }
            catch (e) {
                actor.translation_y = Constants.px(4);
            }
        }
    }
    _restoreForegroundAfterHideReversal(windowHandoff = false) {
        const actors = [this.searchEntry, this._viewSwitcher];
        const activeActor = this._getViewActor(this._viewMode);
        if (activeActor && this._viewMode !== ViewMode.WORKSPACES)
            actors.push(activeActor);
        for (const actor of actors) {
            if (!actor)
                continue;
            try {
                actor.remove_all_transitions();
                Constants.ease(actor, {
                    opacity: 255,
                    translation_y: 0,
                    delay: windowHandoff && (actor === this.searchEntry || actor === this._viewSwitcher)
                        ? Motion.overviewChromeDelay : 0,
                    duration: windowHandoff && (actor === this.searchEntry || actor === this._viewSwitcher)
                        ? Motion.overviewChromeEnter : this._nonWindowAnimationDuration(true),
                    mode: windowHandoff ? Motion.overviewEnterMode : Motion.overviewEmptyEnterMode
                });
            }
            catch (e) {
                actor.translation_y = 0;
                actor.opacity = 255;
            }
        }
    }
    _getOverviewMonitorGeometry(monitorIndex) {
        if (Main.panelManager &&
            typeof Main.panelManager.getOverviewMonitorGeometry === 'function')
            return Main.panelManager.getOverviewMonitorGeometry(monitorIndex);
        let monitor = Main.layoutManager.monitors[monitorIndex] ||
            Main.layoutManager.primaryMonitor;
        return {
            x: monitor.x,
            y: monitor.y,
            width: monitor.width,
            height: monitor.height
        };
    }
    _createDesktopBackground() {
        // The background actor of a monitor shares Muffin's wallpaper texture
        // and can dim itself in its shader, like GNOME Shell's Overview. On
        // Cinnamon 6.8 the per-monitor compositor background is dimmed
        // through its opacity over black instead (see overviewBackdrop.js).
        const dimmable = this._backdrop.createDimmableBackground();
        if (dimmable)
            return { actor: dimmable, hasDesktopCoverage: true };
        // Cinnamon 6.7+ exposes the compositor-native cross-session helper.
        // Prefer it when available: X11 gets root-pixmap actors and Wayland
        // gets the layer-shell background for each monitor without copying
        // texture data in JavaScript.
        if (typeof Main.createFullScreenBackground === 'function') {
            try {
                const actor = Main.createFullScreenBackground();
                if (actor)
                    return { actor, hasDesktopCoverage: true };
            }
            catch (e) { }
        }
        // Some Muffin builds expose the per-monitor primitive before Cinnamon
        // grows the Main helper. Feature-detect it instead of version-gating.
        if (typeof Meta.create_background_for_monitor === 'function') {
            const container = new Clutter.Actor();
            let complete = Main.layoutManager.monitors.length > 0;
            for (let i = 0; i < Main.layoutManager.monitors.length; i++) {
                const monitor = Main.layoutManager.monitors[i];
                let actor = null;
                try {
                    actor = Meta.create_background_for_monitor(global.display, i);
                }
                catch (e) { }
                if (!actor) {
                    complete = false;
                    continue;
                }
                actor.set_position(monitor.x, monitor.y);
                actor.set_size(monitor.width, monitor.height);
                container.add_actor(actor);
            }
            if (complete)
                return { actor: container, hasDesktopCoverage: true };
            Lifecycle.destroy(container);
        }
        // Cinnamon 6.6 X11 fallback. This shares the compositor wallpaper
        // texture and is therefore still cheap; the experimental 6.6 Wayland
        // backend has no equivalent public primitive. Window Overview can
        // provide opaque, themed coverage with its own backdrop instead.
        if (!Meta.is_wayland_compositor() && Meta.X11BackgroundActor) {
            try {
                return {
                    actor: Meta.X11BackgroundActor.new_for_display(global.display),
                    hasDesktopCoverage: true
                };
            }
            catch (e) { }
        }
        return { actor: new Clutter.Actor(), hasDesktopCoverage: false };
    }
    _prepareWindowBackdrop() {
        // Lightweight mode always drops the wallpaper; symbolic previews are
        // an extra saving on top of it, not a reason to paint more.
        const solid = Constants.preferences.lightweight ||
            (Meta.is_wayland_compositor() && !this._backgroundHasDesktopCoverage);
        if (this._backgroundShade && solid !== this._solidWindowBackdrop) {
            if (solid) {
                Lifecycle.removeTransitions(this._background);
                if (this._background)
                    this._background.opacity = 255;
            }
            // The first child is the wallpaper. Keep its sibling shade mapped.
            const wallpaper = this._background?.get_first_child();
            if (wallpaper)
                wallpaper.visible = !solid;
            Extension.theme.bind(this._backgroundShade, solid ? 'backdropOpaque' : 'backdrop');
            Lifecycle.removeTransitions(this._backgroundShade);
            this._backgroundShade.opacity = 255;
            this._solidWindowBackdrop = solid;
        }
        if (this._backgroundHasDesktopCoverage || this._solidWindowBackdrop)
            this._hideDesktopWindowGroup();
        else
            this._restoreDesktopWindowGroup();
    }
    // Lightweight Apps and Search keep one opaque layer for the whole
    // transition; only the content fades. Fading the backdrop paints the live
    // desktop and the backdrop in every frame, which held a GeForce 210 at
    // 30 FPS. The desktop returns when the closing content is gone.
    _launcherBackdropSolid() {
        return this._solidWindowBackdrop && Constants.preferences.lightweight &&
            this._viewMode !== ViewMode.WORKSPACES;
    }
    _onDarknessChanged() {
        // A closing scene is already giving way to the desktop.
        if (!this.visible || this._hideInProgress)
            return;
        this._backdrop.darknessChanged(this.animationInProgress && !this._solidWindowBackdrop &&
            this._viewMode === ViewMode.WORKSPACES && this._hasActiveWindowScene());
    }
    syncLightweightBackdrop() {
        if (this.visible && !this._hideInProgress &&
            (this._solidWindowBackdrop || this._hasActiveWindowScene()))
            this._prepareWindowBackdrop();
        // The pre-built scene captured the previous settings.
        this._scene.settingsChanged();
    }
    _hideDesktopWindowGroup() {
        if ((!this._backgroundHasDesktopCoverage && !this._solidWindowBackdrop) ||
            this._windowGroupVisibilityCaptured)
            return;
        const windowGroup = global.window_group;
        if (!windowGroup || windowGroup.is_finalized())
            return;
        this._windowGroupVisibilityCaptured = true;
        this._windowGroupWasVisible = !!windowGroup.visible;
        if (this._windowGroupWasVisible) {
            try {
                windowGroup.hide();
            }
            catch (e) {
                this._windowGroupVisibilityCaptured = false;
            }
        }
    }
    _restoreDesktopWindowGroup() {
        if (!this._windowGroupVisibilityCaptured)
            return;
        const shouldShow = this._windowGroupWasVisible;
        this._windowGroupVisibilityCaptured = false;
        this._windowGroupWasVisible = true;
        if (!shouldShow)
            return;
        const windowGroup = global.window_group;
        if (!windowGroup || windowGroup.is_finalized())
            return;
        try {
            windowGroup.show();
        }
        catch (e) { }
    }
    _animateVisible() {
        if (this.visible || this.animationInProgress)
            return;
        try {
            this._createVisibleScene();
        }
        catch (error) {
            // Failed construction must return desktop input before propagating.
            this._shown = false;
            this._shownTemporarily = false;
            this._emitHiding();
            this._hideDone(++this._animationGeneration);
            this._completePanelRelease(this._animationGeneration);
            this._flushDeferredTeardown();
            throw error;
        }
    }
    _createVisibleScene() {
        // GTK may become available after extension startup. Retry only a
        // missing palette source, once per opening, without polling or timers.
        Extension.theme.initialize(true);
        Extension.theme.watchDarkness(() => this._onDarknessChanged());
        // A rapid reopen before the first stable desktop paint keeps panel
        // ownership in Overview mode and cancels the pending native release.
        this._cancelPanelReleaseBarrier();
        this._cancelLauncherWarmup();
        this._scene.cancelBuild();
        // Window actors remain session-owned and are refreshed each opening.
        // Keep the bounded launcher UI warm instead of decoding its icons and
        // rebuilding its grid on every activation, including rapid reopen.
        this._flushDeferredTeardown(true);
        // ── Background layer ──────────────────────────────────────────────────
        // Reproduce the desktop wallpaper behind a translucent dark shade.
        this._background = new Clutter.Actor();
        this._background.set_position(0, 0);
        this._background.set_size(global.screen_width, global.screen_height);
        this._group.add_actor(this._background);
        const desktopBackground = this._createDesktopBackground();
        this._backgroundHasDesktopCoverage = desktopBackground.hasDesktopCoverage;
        this._background.add_actor(desktopBackground.actor);
        // Palette, border and text contrast adapt to the GTK window theme.
        // The wallpaper actor and the translucent tint are deliberately split:
        // Apps/Search fade the complete background actor, while Window Overview
        // keeps wallpaper coverage opaque and fades only this tint. That lets the
        // backdrop animate without exposing a real full-screen window underneath
        // a moving clone. The root Overview actor itself never participates in
        // the visual fade.
        let backgroundShade = new St.Widget({
            reactive: false,
            style_class: 'cmo-background',
            opacity: 255
        });
        Extension.theme.bind(backgroundShade, 'backdrop');
        this._backgroundShade = backgroundShade;
        backgroundShade.set_size(global.screen_width, global.screen_height);
        this._background.add_actor(backgroundShade);
        this.visible = true;
        this.animationInProgress = true;
        this._coverPane = new Clutter.Rectangle({ opacity: 0, reactive: true });
        this._group.add_actor(this._coverPane);
        this._coverPane.set_position(0, 0);
        this._coverPane.set_size(global.screen_width, global.screen_height);
        this._coverPane.connect('event', () => true);
        this._coverPane.hide();
        // Unredirect is an X11 compositor optimisation. Calling these
        // Meta APIs on the experimental Wayland backend is unnecessary and
        // ties the extension to X11-only compositor state.
        if (!this._unredirectDisabled && !Meta.is_wayland_compositor() &&
            typeof Meta.disable_unredirect_for_display === 'function') {
            try {
                Meta.disable_unredirect_for_display(global.display);
                this._unredirectDisabled = true;
            }
            catch (e) {
                this._unredirectDisabled = false;
            }
        }
        // Build and stage the complete scene while the root remains hidden.
        // Mapping an incomplete tree is what allows a background-only frame or
        // the live desktop to leak between clone creation and the first fade.
        Lifecycle.removeTransitions(this._group);
        this._group.opacity = 255;
        this._ensureLauncher();
        // Cached actors predate the new background/workspaces; restore layer
        // order explicitly rather than removing and reattaching their trees.
        this._background.lower_bottom();
        for (const actor of [this.appGrid?.actor, this.searchResultsPanel?.actor,
            this.searchEntry, this._viewSwitcher])
            actor?.raise_top();
        this._restackShadows();
        this._mountView(this._requestedViewMode, true);
        // Geometry is needed before the entrance animation, but window clones
        // must still be sitting on their live desktop frames when `showing`
        // starts their native movement.
        this._layoutContents(true);
        // ── Stage key handlers ─────────────────────────────────────────────────
        this._stageKeyPressId = global.stage.connect('key-press-event', this._onStageKeyPress.bind(this));
        this._stageTabCaptureId = global.stage.connect('captured-event', this._onStageCapturedKeyEvent.bind(this));
        // _setBaseView assigns focus to the destination directly. Printable
        // keys from either base view are forwarded to search by the stage.
        Main.panelManager.enterOverviewMode();
        this._coverPane.raise_top();
        this._coverPane.show();
        this._setBaseView(this._requestedViewMode, false);
        const windowHandoff = this._hasActiveWindowScene(this._requestedViewMode);
        this._windowHandoffActive = windowHandoff;
        this.workspacesView?.setWindowHandoffPreviews(windowHandoff);
        // Paint the controls after visible previews finish moving, unless input needs them sooner.
        const deferControls = windowHandoff && (this.workspacesView?.getActiveWorkspace()?._monitors.some(monitor => monitor._windows.some(clone => Lifecycle.showsOnWorkspace(clone.metaWindow))) ?? false);
        this._openingControlsDeferred = deferControls;
        if (windowHandoff || (Constants.preferences.lightweight && this._viewMode !== ViewMode.WORKSPACES))
            this._prepareWindowBackdrop();
        // Stage the first mapped frame before making the root visible.
        // Apps/Search fade the complete wallpaper and tint. Workspaces map
        // the wallpaper at full opacity, with a separate tint fade for clones.
        this._group.opacity = 255;
        if (this._background) {
            Lifecycle.removeTransitions(this._background);
            this._background.opacity = this._viewMode === ViewMode.WORKSPACES || this._launcherBackdropSolid() ? 255 : 0;
        }
        if (this._backgroundShade) {
            Lifecycle.removeTransitions(this._backgroundShade);
            this._backgroundShade.opacity = windowHandoff && !this._solidWindowBackdrop
                ? (this._backdrop.dimActors.length ? 0 : Motion.overviewWindowBackdropInitialOpacity) : 255;
        }
        this._stageForegroundEntrance(windowHandoff);
        // Everything that can paint is now in its intentional initial state.
        // Map once, then start the native window/background/foreground transitions.
        this._group.show();
        this._emitShowing();
        if (this._destroyed)
            return;
        if (!deferControls)
            this._animateForegroundEntrance(windowHandoff);
        const showDuration = windowHandoff
            ? Motion.overviewWindowEnter
            : this._nonWindowAnimationDuration(true);
        this._startVisibilityTransition(255, showDuration, Motion.overviewEnterMode, false, (generation) => this._showDone(generation), windowHandoff);
    }
    showTemporarily() {
        if (this._shownTemporarily || this._cannotShow())
            return;
        this._shownTemporarily = true;
        this._syncInputMode();
        this._animateVisible();
    }
    _currentEventIsKey() {
        try {
            const type = Clutter.get_current_event()?.type();
            return type === Clutter.EventType.KEY_PRESS || type === Clutter.EventType.KEY_RELEASE;
        }
        catch (e) {
            return false;
        }
    }
    _currentEventIsNativeOverviewAction() {
        let event = null;
        try {
            event = Clutter.get_current_event();
        }
        catch (e) { }
        if (!event)
            return false;
        try {
            const type = event.type();
            // Cinnamon 6.6 binds the Overview to switch-to-workspace-down
            // (WORKSPACE_DOWN, Super_L by default) and already has ActionMode;
            // 6.8 adds TOGGLE_WINDOW_SELECTION. Accept whichever this runtime
            // defines: keying the choice on ActionMode made 6.6.9 treat the
            // second Super press as a close and lost the double press to Apps.
            const actions = [Meta.KeyBindingAction.WORKSPACE_DOWN, Meta.KeyBindingAction.TOGGLE_WINDOW_SELECTION]
                .filter(action => typeof action === 'number');
            if (type === Clutter.EventType.KEY_PRESS) {
                const action = global.display.get_keybinding_action(event.get_key_code(), Cinnamon.get_event_state(event));
                return actions.includes(action);
            }
            // Cinnamon 6.8 dispatches a modifier-only binding on release. The
            // release state includes the very modifier that is being released.
            const toggle = Meta.KeyBindingAction.TOGGLE_WINDOW_SELECTION;
            return typeof toggle === 'number' && type === Clutter.EventType.KEY_RELEASE &&
                global.display.get_keybinding_action(event.get_key_code(), 0) === toggle;
        }
        catch (e) {
            return false;
        }
    }
    hide() {
        // Cinnamon routes a repeated native Overview binding through hide()
        // while modal. Resolve the action so a reconfigured binding still works.
        if (this._activationController &&
            this._currentEventIsNativeOverviewAction()) {
            const result = this._activationController.activate();
            if (Constants.isDebugEnabled())
                Constants.debugLog('[CMO][Overview] native modal action result=' + result);
            return result;
        }
        return this._hideNow();
    }
    _hideNow() {
        if (this._destroyed)
            return;
        Lifecycle.removeSource(this._openDelayId);
        this._openDelayId = 0;
        // Internal close path. It intentionally does not inspect the current
        // Clutter event: callers such as ActivationController have already
        // classified the action. Keeping event routing out of this method also
        // makes mouse/button closes deterministic while a key event is active.
        if (this._activationController)
            this._activationController.cancel();
        this._keyboard._setComposePending(false);
        if (!this._shown)
            return;
        // Destroying a drag source before its native grab is released can
        // leave Cinnamon waiting for a release on a finalized actor.
        // Do not block closing for unrelated or recently completed global DND
        // operations; a broad global-DND guard can swallow legitimate closes.
        if (this._workspaceDragCloseId || this.workspacesView?.isDragInProgress?.()) {
            this._closeAfterWorkspaceDrag = true;
            return;
        }
        this._cancelWorkspaceDragClose();
        this._shown = false;
        this._requestedViewMode = ViewMode.WORKSPACES;
        if (!this._shownTemporarily)
            this._animateNotVisible();
        else
            this.searchResultsPanel?.cancelSearch();
        this._syncInputMode();
        if (this._buttonPressId > 0)
            this._group.disconnect(this._buttonPressId);
        this._buttonPressId = 0;
    }
    _cancelWorkspaceDragClose() {
        this._closeAfterWorkspaceDrag = false;
        Lifecycle.removeSource(this._workspaceDragCloseId);
        this._workspaceDragCloseId = 0;
    }
    hideTemporarily() {
        if (!this._shownTemporarily)
            return;
        this._shownTemporarily = false;
        if (!this._shown)
            this._animateNotVisible();
        this._syncInputMode();
    }
    isOpenOrPending() {
        return !this._destroyed && (this.visible || this._shown || this._shownTemporarily || this._openDelayId > 0);
    }
    closeForDesktop() {
        if (!this.isOpenOrPending())
            return false;
        this._hideNow();
        if (this._shownTemporarily)
            this.hideTemporarily();
        return true;
    }
    _createViewSwitcher() {
        this._viewSwitcher = new St.BoxLayout({
            x_expand: false,
            y_expand: false,
            style_class: 'cmo-switcher'
        });
        // A press here dismisses an open context menu and still switches view.
        this._viewSwitcher._overviewPassDismissClick = true;
        const createViewButton = (labelText) => {
            const label = new St.Label({
                text: labelText,
                style_class: 'cmo-view-label',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER
            });
            const button = new St.Button({
                child: label,
                style_class: 'cmo-view-button',
                reactive: true,
                can_focus: true,
                track_hover: true,
                x_expand: false
            });
            Constants.nameFromLabel(button, label);
            return button;
        };
        this._workspaceViewButton = createViewButton(_('Windows'));
        this._appsViewButton = createViewButton(_('Applications'));
        this._workspaceViewButton.connect('clicked', () => {
            this.showWorkspaces();
        });
        this._appsViewButton.connect('clicked', () => {
            this.showAppGrid();
        });
        for (const [button, mode] of [[this._workspaceViewButton, ViewMode.WORKSPACES],
            [this._appsViewButton, ViewMode.APPS]]) {
            button.connect('enter-event', () => {
                const activeMode = this._viewMode === ViewMode.SEARCH ? this._viewBeforeSearch : this._viewMode;
                Extension.theme.bind(button, 'viewButton', activeMode === mode ? 'selected' : 'hover');
                return false;
            });
            button.connect('leave-event', () => { this._updateViewSwitcher(); return false; });
        }
        this._viewSwitcher.add_actor(this._workspaceViewButton);
        this._viewSwitcher.add_actor(this._appsViewButton);
        this._group.add_actor(this._viewSwitcher);
        this._switcherShadow = Extension.theme.addShadow(this._viewSwitcher, 'switcher', this._group);
        Extension.theme.bind(this._viewSwitcher, 'switcher');
        this._updateViewSwitcher();
    }
    _updateViewSwitcher() {
        const activeMode = this._viewMode === ViewMode.SEARCH ? this._viewBeforeSearch : this._viewMode;
        for (const [button, mode] of [[this._workspaceViewButton, ViewMode.WORKSPACES],
            [this._appsViewButton, ViewMode.APPS]]) {
            if (activeMode === mode) {
                button?.add_style_pseudo_class('active');
                if (button)
                    Extension.theme.bind(button, 'viewButton', true);
            }
            else {
                button?.remove_style_pseudo_class('active');
                if (button)
                    Extension.theme.bind(button, 'viewButton', false);
            }
        }
    }
    _getViewActor(mode) {
        if (mode === ViewMode.WORKSPACES)
            return this.workspacesView ? this.workspacesView.actor : null;
        if (mode === ViewMode.APPS)
            return this.appGrid ? this.appGrid.actor : null;
        if (mode === ViewMode.SEARCH)
            return this.searchResultsPanel
                ? this.searchResultsPanel.actor
                : null;
        return null;
    }
    _mountView(mode, opening = false) {
        if (mode === ViewMode.WORKSPACES && !this.workspacesView) {
            const spare = this._scene.take(opening);
            this.workspacesView = spare ?? new WorkspacesView.WorkspacesView(this, opening);
            this.workspacesView.setWindowOverlaysSuppressed(this.animationInProgress);
            this._connectWorkspaceLayout();
            const actor = this.workspacesView.actor;
            actor.hide();
            if (!spare)
                this._group.add_actor(actor);
            this._group.set_child_above_sibling(actor, this._background);
            return true;
        }
        if (mode === ViewMode.APPS && !this.appGrid) {
            this.appGrid = new AppGrid.AppGrid(() => this._focusSearchEntry(), () => this._rewarmLauncher(), {
                begin: (source, time) => {
                    Lifecycle.removeSource(this._appDragRestoreId);
                    this._appDragRestoreId = 0;
                    this._activationController?.cancel();
                    this._setBaseView(ViewMode.WORKSPACES, false);
                    this.workspacesView?.beginDrag(source, time);
                },
                end: (source, success) => {
                    this.workspacesView?.endDrag(source);
                    if (!success && !this._destroyed && !this._closeAfterWorkspaceDrag) {
                        // Let Cinnamon restore focus from its DND grab first.
                        this._appDragRestoreId = Mainloop.idle_add(() => {
                            this._appDragRestoreId = 0;
                            if (this._shown && !this._hideInProgress && this._viewMode === ViewMode.WORKSPACES)
                                this._setBaseView(ViewMode.APPS, false);
                            return false;
                        });
                    }
                }
            });
            const actor = this.appGrid.actor;
            actor.hide();
            this._group.add_actor(actor);
            this._group.set_child_below_sibling(actor, this.searchResultsPanel?.actor ?? this.searchEntry);
            this._restackShadows();
            return true;
        }
        return false;
    }
    _prepareViewMode(mode) {
        // A tab request can beat the queued monitor layout to the next redraw.
        if (this._viewLayout && this._viewLayout.geometries.length !== Main.layoutManager.monitors.length)
            this._layoutContents();
        if (this._mountView(mode))
            this._layoutView(mode);
        if (mode === ViewMode.APPS)
            this.appGrid?.prepare();
    }
    _syncDerivedViewState() {
        // Public compatibility flags are derived from one authoritative mode.
        // Keeping this in one place prevents transient combinations such as
        // _viewMode=workspaces with isSearchVisible=true during future edits.
        this.isSearchVisible = this._viewMode === ViewMode.SEARCH;
        this.isAppGridVisible = this._viewMode === ViewMode.APPS;
    }
    _resetViewActor(actor, visible) {
        if (!actor)
            return;
        try {
            actor.remove_all_transitions();
        }
        catch (e) { }
        actor.translation_y = 0;
        actor.opacity = 255;
        if (visible)
            actor.show();
        else
            actor.hide();
    }
    _applyViewMode(mode, animate) {
        this.searchEntry?._menu?.close(false);
        let previousMode = this._viewMode;
        this._prepareViewMode(mode);
        // Only now: a monitor layout still queued rebuilds the window view above.
        let outgoing = this._getViewActor(previousMode);
        this._viewMode = mode;
        if (mode !== ViewMode.WORKSPACES) {
            // Apps/Search keep the Windows backdrop: on dark themes the shader
            // dim (wallpaper hue preserved, as in GNOME), on light themes the
            // veil. Swapping in the theme tint here changed the tone between views.
            if (this._backdrop.dimActors.length && this._backdrop.staticBackdropVeiled() &&
                (this._backdrop.veilPending || this._backdrop.dimOnly || this._backdrop.animating)) {
                this._backdrop.veilPending = false;
                this._backdrop.dimOnly = false;
                if (animate && !this.animationInProgress)
                    this._backdrop.animateVeil(1, VEIL_REVEAL, Clutter.AnimationMode.EASE_IN_OUT_QUAD);
                else
                    this._backdrop.settleBackdrop(true);
            }
            this._revealOpeningControls();
        }
        else if (this._backdrop.dimActors.length && !this.animationInProgress && !this._backdrop.dimOnly &&
            !this._solidWindowBackdrop && !this._backdrop.windowsVeiled()) {
            // Back to Windows on a dark theme: return to the shader dim alone.
            this._backdrop.dimOnly = true;
            if (animate)
                this._backdrop.animateVeil(0, VEIL_REVEAL, Clutter.AnimationMode.EASE_IN_OUT_QUAD);
            else
                this._backdrop.settleBackdrop(false);
        }
        this._syncDerivedViewState();
        if (mode === ViewMode.WORKSPACES && this._hasActiveWindowScene(mode))
            this._prepareWindowBackdrop();
        this._notifyExternalState();
        if (previousMode === ViewMode.SEARCH && mode === ViewMode.WORKSPACES &&
            this.workspacesView)
            this.workspacesView.setWindowOverlaysSuppressed(false);
        if (previousMode === ViewMode.APPS && mode !== ViewMode.APPS &&
            this.appGrid)
            this.appGrid.closeContextMenu(false);
        let incoming = this._getViewActor(mode);
        let actors = [
            this._getViewActor(ViewMode.WORKSPACES),
            this._getViewActor(ViewMode.APPS),
            this._getViewActor(ViewMode.SEARCH)
        ];
        this._viewAnimationGeneration++;
        let generation = this._viewAnimationGeneration;
        let canAnimate = Constants.preferences.animations && animate !== false &&
            previousMode !== mode &&
            incoming && outgoing &&
            this.visible && !this._hideInProgress &&
            Number(this._group.opacity) > 16;
        this._viewTransitionPending = !!canAnimate;
        const finishIncoming = () => {
            if (generation === this._viewAnimationGeneration)
                this._viewTransitionPending = false;
        };
        for (let i = 0; i < actors.length; i++) {
            let actor = actors[i];
            if (!actor || actor === incoming || actor === outgoing)
                continue;
            this._resetViewActor(actor, false);
        }
        if (!canAnimate || !incoming || !outgoing) {
            if (outgoing && outgoing !== incoming)
                this._resetViewActor(outgoing, false);
            this._resetViewActor(incoming, true);
            this._updateViewSwitcher();
            return;
        }
        let incomingWasVisible = !!incoming.visible;
        let incomingOpacity = incomingWasVisible
            ? Number(incoming.opacity)
            : 0;
        let incomingOffset = incomingWasVisible
            ? Number(incoming.translation_y || 0)
            : Constants.px(9);
        Lifecycle.removeTransitions(incoming);
        Lifecycle.removeTransitions(outgoing);
        incoming.opacity = isFinite(incomingOpacity)
            ? Math.max(0, Math.min(255, incomingOpacity))
            : 0;
        incoming.translation_y = isFinite(incomingOffset)
            ? incomingOffset
            : Constants.px(9);
        incoming.show();
        if (mode === ViewMode.SEARCH && previousMode !== ViewMode.SEARCH) {
            // Search rows are already built. Retire the previous surface in
            // the same frame so no window/grid pixels remain visible behind
            // the card; only the ready Search surface performs the short fade.
            this._resetViewActor(outgoing, false);
            incoming.opacity = 0;
            incoming.translation_y = Constants.px(6);
            Constants.ease(incoming, {
                opacity: 255,
                translation_y: 0,
                duration: VIEW_SWITCH_TIME,
                mode: Motion.enterMode,
                onComplete: finishIncoming
            });
            this._updateViewSwitcher();
            return;
        }
        if (previousMode === ViewMode.SEARCH && mode !== ViewMode.SEARCH) {
            // clear() has already retired the search contents. Do not remap an
            // empty search card merely to fade it out; restore only the base
            // surface that owned the search session.
            this._resetViewActor(outgoing, false);
            incoming.opacity = 0;
            incoming.translation_y = Constants.px(-4);
            Constants.ease(incoming, {
                opacity: 255,
                translation_y: 0,
                duration: VIEW_SWITCH_TIME,
                mode: Motion.enterMode,
                onComplete: finishIncoming
            });
            this._updateViewSwitcher();
            return;
        }
        outgoing.show();
        Constants.ease(outgoing, {
            opacity: 0,
            translation_y: Constants.px(-6),
            // Use VIEW_SWITCH_TIME as the upper bound so the outgoing view
            // never finishes before the incoming one starts to be visible.
            // This synchronises both halves of the cross-fade and eliminates
            // blank frames that occurred when VIEW_SWITCH_OUT_TIME (75 ms) was
            // shorter than the incoming delay.
            duration: VIEW_SWITCH_TIME,
            mode: Motion.exitMode,
            onComplete: () => {
                if (generation !== this._viewAnimationGeneration)
                    return;
                this._resetViewActor(outgoing, false);
            }
        });
        Constants.ease(incoming, {
            opacity: 255,
            translation_y: 0,
            duration: VIEW_SWITCH_TIME,
            mode: Motion.enterMode,
            onComplete: finishIncoming
        });
        this._updateViewSwitcher();
    }
    _clearSearch() {
        this._searchAppMenu?.close(false);
        this._cancelSearchViewEntrance();
        if (this.searchResultsPanel)
            this.searchResultsPanel.clear();
        if (this.searchEntry && this.searchEntry.get_text() !== '') {
            this._ignoreSearchChange = true;
            this.searchEntry.set_text('');
            this._keyboard._normalizeSearchCaret(true);
            this._ignoreSearchChange = false;
        }
        this.isSearchVisible = false;
    }
    _setBaseView(mode, animate, boundary = null) {
        this._keyboard._setComposePending(false);
        if (mode !== ViewMode.APPS)
            mode = ViewMode.WORKSPACES;
        if (this._focusIdleId)
            Mainloop.source_remove(this._focusIdleId);
        this._focusIdleId = 0;
        this._keyboard._viewFocusBoundary = boundary;
        this._requestedViewMode = mode;
        this._viewBeforeSearch = mode;
        this._clearSearch();
        this._applyViewMode(mode, animate);
        if (this._shown) {
            this._keyboard._focusCurrentView(boundary);
            const viewActor = this._getViewActor(mode);
            const attemptedFocus = global.stage.get_key_focus();
            if (viewActor && !viewActor.contains(attemptedFocus)) {
                // Some actors cannot receive focus until their first layout.
                // Retry only if the user has not focused something else.
                this._focusIdleId = Mainloop.idle_add(() => {
                    this._focusIdleId = 0;
                    if (!this._destroyed && this._shown && !this._hideInProgress &&
                        this._viewMode === mode &&
                        global.stage.get_key_focus() === attemptedFocus)
                        this._keyboard._focusCurrentView(boundary);
                    return false;
                });
            }
        }
    }
    _onSearchTextChanged() {
        if (this._destroyed || !this.searchEntry)
            return;
        if (this._ignoreSearchChange)
            return;
        if (this._focusIdleId)
            Mainloop.source_remove(this._focusIdleId);
        this._focusIdleId = 0;
        this._keyboard._textExpected = false;
        this._keyboard._queueSearchCaretNormalization();
        let text = this.searchEntry.get_text();
        if (text.trim().length > 0) {
            // If the user starts typing during the delayed window handoff, the
            // search entry becomes interaction chrome and should answer them
            // immediately instead of remaining visually hidden until settle.
            if (this._windowHandoffActive && this.searchEntry.opacity < 255) {
                try {
                    this.searchEntry.remove_all_transitions();
                    Constants.ease(this.searchEntry, {
                        opacity: 255,
                        translation_y: 0,
                        duration: 70,
                        mode: Motion.feedbackMode
                    });
                }
                catch (e) {
                    this.searchEntry.opacity = 255;
                    this.searchEntry.translation_y = 0;
                }
            }
            // Typing is an explicit interaction with the open Overview; cancel
            // a pending single-activation close so the UI cannot disappear
            // while the user starts a search.
            if (this._activationController)
                this._activationController.cancel();
            let enteringSearch = this._viewMode !== ViewMode.SEARCH;
            if (enteringSearch)
                this._queueSearchViewEntrance();
            if (this.searchResultsPanel) {
                const expectedText = text;
                this.searchResultsPanel.queueSearch(text, enteringSearch || this._searchViewPending
                    ? () => {
                        if (!this.searchEntry || this.searchEntry.get_text() !== expectedText)
                            return;
                        this._commitSearchViewEntrance(expectedText);
                    }
                    : null);
            }
            return;
        }
        // Typing or pasting over selected text empties the field for a moment.
        // Leaving Search for that would show the windows for some frames and
        // take key focus from the field.
        if (this._viewMode === ViewMode.SEARCH && global.stage.get_key_focus() === this.searchEntry.clutter_text) {
            this._emptySearchId ||= Meta.later_add(Meta.LaterType.BEFORE_REDRAW, () => {
                this._emptySearchId = 0;
                if (this._shown && !this._hideInProgress && this.searchEntry && !this.searchEntry.get_text().trim())
                    this._leaveEmptySearch();
                return false;
            });
            return;
        }
        this._leaveEmptySearch();
    }
    _leaveEmptySearch() {
        const hadPendingSearch = this._searchViewPending;
        this._searchAppMenu?.close(false);
        this._cancelSearchViewEntrance();
        if (this.searchResultsPanel)
            this.searchResultsPanel.clear();
        if (this._viewMode === ViewMode.SEARCH) {
            this._applyViewMode(this._viewBeforeSearch, true);
            this._keyboard._focusCurrentView();
        }
        else if (hadPendingSearch && this._viewBeforeSearch === ViewMode.WORKSPACES &&
            this.workspacesView) {
            this.workspacesView.setWindowOverlaysSuppressed(false);
        }
    }
    _onSearchActivated() {
        if (this._destroyed || !this._shown || this._hideInProgress ||
            !this.searchEntry || !this.searchResultsPanel)
            return;
        this._flushSearchViewEntrance();
        // Enter and a result click share one action and one priority order. If
        // no queued build existed, render the current text synchronously.
        if (this.searchResultsPanel._lastQuery !== this.searchEntry.get_text())
            this.searchResultsPanel.search(this.searchEntry.get_text());
        if (this._searchViewPending)
            this._commitSearchViewEntrance();
        this.searchResultsPanel.activateSelected();
    }
    toggle() {
        // Keep keyboard ownership in Cinnamon. The controller never inspects
        // key symbols or bindings; it reacts only to native Overview actions.
        let result = this._activationController
            ? this._activationController.activate()
            : undefined;
        if (Constants.isDebugEnabled())
            Constants.debugLog('[CMO][Overview] toggle result=' + String(result));
        return result;
    }
    // Cinnamon 6.8 drives the Overview from a followed touchpad swipe:
    // gestureBegin(), gestureUpdate(progress) and one gestureEnd(target).
    // Modern Overview has no progressive reveal, so the swipe is committed
    // when the fingers lift, with the regular show or hide animation.
    get gestureInProgress() {
        return this._gestureShowing !== null;
    }
    gestureBegin() {
        if (this._gestureShowing !== null || this.animationInProgress)
            return false;
        this._gestureShowing = !this._shown;
        return true;
    }
    gestureUpdate(_progress) {
    }
    gestureEnd(target, _duration) {
        const showing = this._gestureShowing;
        this._gestureShowing = null;
        if (showing === null)
            return;
        if (showing && target >= 0.5 && !this._shown)
            this.show();
        else if (!showing && target < 0.5 && this._shown)
            this.hide();
    }
    showAppGrid() {
        if (this._activationController)
            this._activationController.cancel();
        this._showView(ViewMode.APPS);
    }
    toggleAppGrid() {
        if (this._activationController)
            this._activationController.cancel();
        if (this._shown && this._viewMode === ViewMode.APPS)
            this._showView(ViewMode.WORKSPACES);
        else
            this._showView(ViewMode.APPS);
    }
    toggleAppsLauncher() {
        if (this._activationController)
            this._activationController.cancel();
        // The panel launcher is an explicit Apps command, not a simulated
        // double activation. Repeating it while Apps is already visible is a
        // direct close, with no 500/300 ms activation-controller window.
        if (this._shown && !this._hideInProgress && this._viewMode === ViewMode.APPS)
            this.hide();
        else
            this._showView(ViewMode.APPS);
    }
    //// Private methods ////
    // Cinnamon 6.6's pushModal(actor, timestamp, options) ignores the action
    // mode and the ungrab callback: its X11 grab lasts until popModal and has
    // no lost-grab notification, exactly like the stock Overview and Expo.
    // Newer runtimes that can break a grab use the callback to close cleanly.
    _pushModal() {
        return Main.pushModal(this._group, undefined, undefined, Cinnamon.ActionMode?.OVERVIEW, () => {
            this.closeForDesktop();
            if (this._modal) {
                Main.popModal(this._group);
                this._modal = false;
            }
        });
    }
    _syncInputMode() {
        if (this.animationInProgress)
            return;
        if (this._shown) {
            if (!this._modal) {
                if (this._pushModal())
                    this._modal = true;
                else
                    this.hide();
            }
        }
        else if (this._shownTemporarily) {
            if (this._modal) {
                Main.popModal(this._group);
                this._modal = false;
            }
            if (!Main.modalCount && global.stage_input_mode !== Cinnamon.StageInputMode.FULLSCREEN) {
                this._previousTemporaryInputMode = global.stage_input_mode;
                global.stage_input_mode = Cinnamon.StageInputMode.FULLSCREEN;
            }
        }
        else {
            if (this._modal) {
                Main.popModal(this._group);
                this._modal = false;
            }
            else if (this._previousTemporaryInputMode !== null && !Main.modalCount &&
                global.stage_input_mode == Cinnamon.StageInputMode.FULLSCREEN)
                global.stage_input_mode = this._previousTemporaryInputMode;
            this._previousTemporaryInputMode = null;
        }
    }
    _prepareHideTransition(windowHandoff = false, onWindowMotionComplete = null) {
        this._openingControlsDeferred = false;
        // A close may interrupt a pointer swipe or a child-view crossfade.
        // Settle those first so the compositor animates one parent opacity
        // rather than several conflicting transitions in the same frame.
        this.cancelWorkspaceSwipe();
        this._cancelSearchViewEntrance();
        this.searchResultsPanel?.cancelSearch();
        this._viewAnimationGeneration++;
        this._viewTransitionPending = false;
        let activeViewActor = this._getViewActor(this._viewMode);
        let viewActors = [
            this.workspacesView ? this.workspacesView.actor : null,
            this.appGrid ? this.appGrid.actor : null,
            this.searchResultsPanel ? this.searchResultsPanel.actor : null
        ];
        for (let actor of viewActors) {
            if (!actor)
                continue;
            try {
                actor.remove_all_transitions();
            }
            catch (e) { }
            actor.translation_y = 0;
            // A window handoff needs opaque clones above its wallpaper even
            // when a view switch was interrupted. Other active views keep
            // their current alpha so closing cannot flash them fully visible.
            if (actor !== activeViewActor || windowHandoff)
                actor.opacity = 255;
            if (actor === activeViewActor)
                actor.show();
            else
                actor.hide();
        }
        for (let actor of [this.searchEntry, this._viewSwitcher]) {
            if (!actor)
                continue;
            try {
                actor.remove_all_transitions();
            }
            catch (e) { }
            actor.translation_y = 0;
        }
        this.searchEntry?._menu?.close(false);
        this.appGrid?.closeContextMenu(false);
        this._searchAppMenu?.close(false);
        Extension.windowContextMenu.closeContextMenu(undefined, false);
        // Keep the currently visible search/app contents intact until the
        // parent transition finishes. Clearing them here made the surface go
        // blank a frame before the fade and read visually as a flash.
        this._keyboard._releaseSearchFocus();
        if (this.workspacesView)
            this.workspacesView.setWindowOverlaysSuppressed(true);
        if (this._viewMode === ViewMode.WORKSPACES && this.workspacesView) {
            this.workspacesView.setWindowHandoffPreviews(windowHandoff);
            this.workspacesView.hide(onWindowMotionComplete);
        }
        // Apps/Search close by fading the complete background actor. If the
        // session previously visited Window Overview, restore the live desktop
        // underneath before that fade starts so the dissolve reveals real
        // windows instead of an empty stage. Window handoff keeps them hidden
        // until clones have returned to desktop geometry.
        if (!windowHandoff && !this._launcherBackdropSolid())
            this._restoreDesktopWindowGroup();
        // Close the controls in parallel with the active view's motion.
        this._animateForegroundExit(windowHandoff);
        if (this._focusIdleId) {
            Mainloop.source_remove(this._focusIdleId);
            this._focusIdleId = 0;
        }
        Lifecycle.removeLater(this._emptySearchId);
        this._emptySearchId = 0;
        if (this._coverPane) {
            this._coverPane.raise_top();
            this._coverPane.show();
        }
        this._emitHiding();
    }
    _animateNotVisible() {
        if (!this.visible || this._hideInProgress)
            return;
        try {
            const windowHandoff = this._hasActiveWindowScene();
            this._windowHandoffActive = windowHandoff;
            const expectedGeneration = this._animationGeneration + 1;
            let windowMotionComplete = !windowHandoff;
            let backdropTimeComplete = false;
            const finishIfSettled = () => {
                if (expectedGeneration !== this._animationGeneration ||
                    !this._hideInProgress || !backdropTimeComplete ||
                    !windowMotionComplete)
                    return;
                this._hideDone(expectedGeneration);
            };
            this._prepareHideTransition(windowHandoff, () => {
                windowMotionComplete = true;
                finishIfSettled();
            });
            if (this._destroyed)
                return;
            const hideDuration = windowHandoff
                ? Motion.overviewWindowBackdropExit
                : this._nonWindowAnimationDuration(false);
            this._startVisibilityTransition(0, hideDuration, Motion.overviewExitMode, true, (generation) => {
                backdropTimeComplete = true;
                if (!windowHandoff || windowMotionComplete) {
                    this._hideDone(generation);
                    return;
                }
                // A missing compositor completion (e.g. a window destroyed
                // while closing) must not leave the modal Overview stuck.
                this._windowExitFallbackId = Mainloop.timeout_add(this._windowMotionSettleTimeout(), () => {
                    this._windowExitFallbackId = 0;
                    if (generation === this._animationGeneration &&
                        this._hideInProgress)
                        this._hideDone(generation);
                    return false;
                });
            }, windowHandoff);
        }
        catch (error) {
            this._shown = false;
            this._shownTemporarily = false;
            this._emitHiding();
            this._hideDone(++this._animationGeneration);
            this._completePanelRelease(this._animationGeneration);
            this._flushDeferredTeardown();
            throw error;
        }
    }
    _showDone(generation) {
        if (generation !== this._animationGeneration)
            return;
        this.animationInProgress = false;
        this._hideInProgress = false;
        this._notifyExternalState();
        this.workspacesView?.setWindowHandoffPreviews(false);
        if (this._background) {
            Lifecycle.removeTransitions(this._background);
            this._background.opacity = 255;
            // Apps/Search are now fully covered by the opaque wallpaper: stop
            // painting the hidden live windows underneath every frame. The
            // close path restores them before its fade starts.
            this._hideDesktopWindowGroup();
        }
        if (this._backdrop.veilPending) {
            // Clones are static now: the tint can be painted again. Lift the
            // shader dim while the veil fades in so the scene never darkens twice.
            this._backdrop.veilPending = false;
            this._backdrop.animateVeil(1, VEIL_REVEAL, Clutter.AnimationMode.EASE_IN_OUT_QUAD);
        }
        else if (this._backgroundShade && !this._backdrop.dimOnly) {
            Lifecycle.removeTransitions(this._backgroundShade);
            this._backgroundShade.opacity = 255;
        }
        const foreground = this._openingControlsDeferred ? [] : [this.searchEntry, this._viewSwitcher];
        if (!this._viewTransitionPending)
            foreground.push(this._getViewActor(this._viewMode));
        for (const actor of foreground) {
            if (!actor)
                continue;
            Lifecycle.removeTransitions(actor);
            actor.translation_y = 0;
            actor.opacity = 255;
        }
        this._revealOpeningControls();
        if (this._coverPane)
            this._coverPane.hide();
        // Initial window positioning deliberately keeps captions/borders out
        // of the scene. Reveal them only after the desktop-to-overview handoff
        // has settled so the focus outline never races ahead of the window.
        if (this.workspacesView)
            this.workspacesView.setWindowOverlaysSuppressed(false);
        // Unsuppressing already calls WorkspacesView._updateVisibility(),
        // which reveals the active workspace overlays. Calling show again
        // repeats every border/caption show and focus refresh at the exact
        // frame where the opening handoff completes.
        this.emit('shown');
        if (this._destroyed)
            return;
        if (!this._shown && !this._shownTemporarily)
            this._animateNotVisible();
        else {
            const focus = global.stage.get_key_focus();
            // Finishing the opening animation must not reset navigation or
            // interrupt typing that started while the animation was running.
            if (focus !== this.searchEntry?.clutter_text &&
                !this._getViewActor(this._viewMode)?.contains(focus))
                this._keyboard._focusCurrentView();
        }
        this._syncInputMode();
        global.sync_pointer();
        // Prepare the first search keystroke's rows once the scene is idle.
        this.searchResultsPanel?.scheduleWarmup();
    }
    _destroyOverviewActors(preserveLauncher = false) {
        this._openingControlsDeferred = false;
        this._cancelSearchViewEntrance();
        Lifecycle.removeLater(this._layoutLaterId);
        this._layoutLaterId = 0;
        this._layoutPending = false;
        this._viewLayout = null;
        this._backdrop.releaseDimScene();
        this._backgroundShade = null;
        this._backgroundHasDesktopCoverage = false;
        this._solidWindowBackdrop = false;
        this._keyboard._cancelSearchCaretNormalization();
        // One failing native cleanup must not leave the other views, their
        // search tasks or display listeners alive after disable.
        const dispose = (name, resource) => {
            if (!resource)
                return null;
            try {
                resource.destroy();
            }
            catch (error) {
                global.logError('Modern Overview: cleanup failed (' + name + ')', error);
                const actor = 'actor' in resource ? resource.actor : resource;
                try {
                    actor.destroy();
                }
                catch (fallbackError) {
                    global.logError('Modern Overview: actor cleanup failed (' + name + ')', fallbackError);
                }
            }
            return null;
        };
        this._coverPane = dispose('cover', this._coverPane);
        this._background = dispose('background', this._background);
        this.workspacesView = dispose('workspaces', this.workspacesView);
        if (preserveLauncher) {
            this._clearSearch();
            this.appGrid?.suspend();
            this.searchResultsPanel?.actor.hide();
            this._keyboard._releaseSearchFocus();
            this.searchEntry?.remove_all_transitions();
            this._viewSwitcher?.remove_all_transitions();
        }
        else {
            Lifecycle.destroy(this._searchAppMenu);
            this._searchAppMenu = null;
            this.appGrid = dispose('applications', this.appGrid);
            this.searchResultsPanel = dispose('search', this.searchResultsPanel);
            this._keyboard._releaseSearchFocus();
            this.searchEntry = dispose('search entry', this.searchEntry);
            this._viewSwitcher = dispose('view switcher', this._viewSwitcher);
            this._workspaceViewButton = null;
            this._appsViewButton = null;
        }
        this._viewMode = ViewMode.WORKSPACES;
        this._syncDerivedViewState();
        this._viewBeforeSearch = ViewMode.WORKSPACES;
        if (!this._shown)
            this._requestedViewMode = ViewMode.WORKSPACES;
    }
    _scheduleDeferredTeardown() {
        if (this._teardownIdleId)
            return;
        let generation = ++this._teardownGeneration;
        this._teardownIdleId = Mainloop.idle_add(() => {
            this._teardownIdleId = 0;
            if (generation !== this._teardownGeneration ||
                this.visible || this._shown || this._shownTemporarily)
                return false;
            this._destroyOverviewActors(true);
            this._scene.scheduleBuild(OverviewScene.REBUILD_DELAY);
            return false;
        });
    }
    _flushDeferredTeardown(preserveLauncher = false) {
        if (this._teardownIdleId) {
            Mainloop.source_remove(this._teardownIdleId);
            this._teardownIdleId = 0;
        }
        this._teardownGeneration++;
        if (this._coverPane || this._background || this.workspacesView ||
            this.appGrid || this.searchResultsPanel || this.searchEntry ||
            this._viewSwitcher)
            this._destroyOverviewActors(preserveLauncher);
    }
    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._emitHiding();
        this._cancelWorkspaceDragClose();
        Lifecycle.removeSource(this._appDragRestoreId);
        this._appDragRestoreId = 0;
        Lifecycle.removeSource(this._openDelayId);
        this._openDelayId = 0;
        this.searchEntry?._menu?.close(false);
        this._keyboard._setComposePending(false);
        // Prevent deferred callbacks from touching actors after the extension
        // has been disabled.
        if (this._activationController) {
            Lifecycle.destroy(this._activationController);
            this._activationController = null;
        }
        this._animationGeneration++;
        this._viewAnimationGeneration++;
        this._viewTransitionPending = false;
        this._cancelVisibilityTimer();
        this._cancelPanelReleaseBarrier();
        this._teardownGeneration++;
        this._cancelLauncherWarmup();
        this._scene.release();
        this.cancelWorkspaceSwipe();
        this._swipe.disconnectCapture();
        if (this._focusIdleId) {
            Mainloop.source_remove(this._focusIdleId);
            this._focusIdleId = 0;
        }
        Lifecycle.removeLater(this._emptySearchId);
        this._emptySearchId = 0;
        if (this._teardownIdleId) {
            Mainloop.source_remove(this._teardownIdleId);
            this._teardownIdleId = 0;
        }
        if (this._stageKeyPressId > 0) {
            Lifecycle.disconnect(global.stage, this._stageKeyPressId);
            this._stageKeyPressId = 0;
        }
        if (this._stageTabCaptureId > 0) {
            Lifecycle.disconnect(global.stage, this._stageTabCaptureId);
            this._stageTabCaptureId = 0;
        }
        if (this._buttonPressId > 0 && this._group) {
            Lifecycle.disconnect(this._group, this._buttonPressId);
            this._buttonPressId = 0;
        }
        this._layoutSignals?.disconnectAllSignals();
        this._layoutSignals = null;
        this._layoutSignature = '';
        if (this._modal && this._group) {
            try {
                Main.popModal(this._group);
            }
            catch (e) { }
            this._modal = false;
        }
        if (this._group) {
            Lifecycle.removeTransitions(this._group);
            try {
                this._group.hide();
            }
            catch (e) { }
        }
        this.visible = false;
        this._shown = false;
        this._shownTemporarily = false;
        this.animationInProgress = false;
        this._hideInProgress = false;
        this._notifyExternalState();
        this._backdrop.releaseDimScene();
        this._backdrop.releaseWallpaper();
        this._restoreDesktopWindowGroup();
        this._flushDeferredTeardown();
        this._restoreShellAfterClose();
        this._searchShadow = this._switcherShadow = null;
        if (this._group) {
            Lifecycle.destroy(this._group);
        }
    }
    _hideDone(generation) {
        if (generation !== this._animationGeneration)
            return;
        this._cancelVisibilityTimer();
        this.cancelWorkspaceSwipe();
        this._viewAnimationGeneration++;
        this._viewTransitionPending = false;
        if (this._stageKeyPressId > 0) {
            Lifecycle.disconnect(global.stage, this._stageKeyPressId);
            this._stageKeyPressId = 0;
        }
        if (this._stageTabCaptureId > 0) {
            Lifecycle.disconnect(global.stage, this._stageTabCaptureId);
            this._stageTabCaptureId = 0;
        }
        // Atomically hand the compositor back to the real desktop. When a
        // window scene used an opaque cloned wallpaper, the live window group
        // stayed hidden for the whole clone return; restore it in the same JS
        // turn that unmaps Overview so no duplicate/full-screen ghost can paint.
        this._backdrop.releaseDimScene();
        this._restoreDesktopWindowGroup();
        // Release the desktop first; retire window/background actors at idle.
        // Keep only the bounded app grid and lightweight launcher chrome warm.
        // They are fully disposed on extension disable, never cloned per open.
        this._group.hide();
        this.visible = false;
        this.animationInProgress = false;
        this._hideInProgress = false;
        this._windowHandoffActive = false;
        this._notifyExternalState();
        if (this._shown || this._shownTemporarily) {
            // The close was reversed before a stable desktop frame. Keep the
            // panel bridge owned by Overview; releasing and reacquiring it here
            // is exactly the final-frame jump this barrier is meant to avoid.
            this._cancelPanelReleaseBarrier();
            this._syncInputMode();
            this._flushDeferredTeardown(true);
            this._animateVisible();
        }
        else {
            this._releasePanelAfterDesktopFrame(generation);
        }
    }
};
Signals.addSignalMethods(Overview.prototype);
