"use strict";
// overviewKeyboard.js - Keyboard and focus inside the open Overview: the
// stage key capture, routing keys between the search entry, the Windows view
// and the Apps grid, Escape handling, input-method composition and the search
// caret. It reads and drives the Overview it belongs to; the Overview keeps
// thin entry points for the signal handlers connected on its actors.
const Clutter = imports.gi.Clutter;
const Cinnamon = imports.gi.Cinnamon;
const Gtk = imports.gi.Gtk;
const Mainloop = imports.mainloop;
const Main = imports.ui.main;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const ViewMode = {
    WORKSPACES: 'workspaces',
    APPS: 'apps',
    SEARCH: 'search'
};
var OverviewKeyboard = class OverviewKeyboard {
    constructor(host) {
        this._searchCaretIdleId = 0;
        this._searchCaretForceEnd = false;
        this._composePending = false;
        this._textDispatch = false;
        // A letter is with the input method and its answer has not come yet.
        this._textExpected = false;
        this._viewFocusBoundary = null;
        this._host = host;
    }
    _queueSearchCaretNormalization(forceEnd = false) {
        if (this._host._destroyed || !this._host.searchEntry)
            return;
        this._searchCaretForceEnd ||= forceEnd;
        if (this._searchCaretIdleId)
            return;
        // text-changed can precede Clutter's inserted/deleted-text cursor
        // delta. Repair only after the entire native buffer update completes.
        this._searchCaretIdleId = Mainloop.idle_add(() => {
            this._searchCaretIdleId = 0;
            const moveToEnd = this._searchCaretForceEnd;
            this._searchCaretForceEnd = false;
            this._normalizeSearchCaret(moveToEnd);
            this._refreshHint();
            return false;
        });
    }
    _cancelSearchCaretNormalization() {
        if (this._searchCaretIdleId)
            Mainloop.source_remove(this._searchCaretIdleId);
        this._searchCaretIdleId = 0;
        this._searchCaretForceEnd = false;
    }
    _normalizeSearchCaret(forceEnd = false) {
        if (this._host._destroyed || !this._host.searchEntry || !this._host.searchEntry.clutter_text)
            return;
        // Focus may change inside text-changed as Search opens/closes. Keep
        // those requests deferred with the in-flight buffer update as well.
        if (this._searchCaretIdleId) {
            this._searchCaretForceEnd ||= forceEnd;
            return;
        }
        try {
            let textActor = this._host.searchEntry.clutter_text;
            let text = this._host.searchEntry.get_text() || '';
            let length = Array.from(text).length;
            let cursor = Number(textActor.get_cursor_position());
            let bound = Number(textActor.get_selection_bound());
            const originalCursor = cursor;
            const originalBound = bound;
            // -1 is Clutter's valid end-of-buffer sentinel. Replacing it with
            // an explicit new length during insertion can advance it twice.
            if (forceEnd || !Number.isInteger(cursor) || cursor < -1 || cursor > length)
                cursor = -1;
            if (forceEnd || !Number.isInteger(bound) || bound < -1 || bound > length)
                bound = cursor;
            if (cursor !== originalCursor)
                textActor.set_cursor_position(cursor);
            if (bound !== originalBound)
                textActor.set_selection_bound(bound);
        }
        catch (e) { }
    }
    _focusSearchEntry() {
        if (!this._host.searchEntry)
            return false;
        this._host._revealOpeningControls();
        this._normalizeSearchCaret(true);
        try {
            this._host.searchEntry.clutter_text.set_cursor_visible(true);
        }
        catch (e) { }
        try {
            this._host.searchEntry.clutter_text.grab_key_focus();
        }
        catch (e) {
            global.stage.set_key_focus(this._host.searchEntry.clutter_text);
        }
        return true;
    }
    _setComposePending(pending) {
        this._composePending = pending;
        if (!pending)
            this._textExpected = false;
        this._refreshHint();
    }
    // St.Entry bases hint visibility on committed text alone. A dead key or
    // an input method can already paint preedit text while get_text() is still
    // empty, so hide the overlapping hint until that commits or is cancelled.
    _refreshHint() {
        const hint = this._host.searchEntry?.get_text() === '' ? this._host.searchEntry.get_hint_actor() : null;
        const visible = !this._composePending && !this._isComposing();
        if (hint && hint.visible !== visible)
            hint.visible = visible;
    }
    // Preedit text has no signal of its own, but it moves the caret. Clutter
    // may report that while painting, so the hint follows from the idle.
    onCaretMoved() {
        const entry = this._host.searchEntry;
        if (entry?.get_text() === '' && entry.get_hint_actor()?.visible === this._isComposing())
            this._queueSearchCaretNormalization();
    }
    _isComposing() {
        const text = this._host.searchEntry?.clutter_text;
        return !!text && text.get_layout().get_text() !== text.get_text();
    }
    // Hands a key to the text as if the entry had received it, so its input
    // method sees it before the shortcuts of the entry. A key it leaves alone
    // is sent again to the source of the event, which must be the text then:
    // a menu item that took the key is already destroyed. Reports whether the
    // text or the input method took it.
    _sendToText(event) {
        const text = this._host.searchEntry?.clutter_text;
        if (!text)
            return false;
        this._textDispatch = true;
        try {
            event.set_source(text);
            return !!text.event(event, false);
        }
        catch (e) {
            return false;
        }
        finally {
            this._textDispatch = false;
        }
    }
    // A letter typed on a view or a result goes on in the entry, through the
    // input method like the ones that follow it there.
    _typeIntoEntry(event, character) {
        const entry = this._host.searchEntry;
        if (!entry)
            return;
        this._focusSearchEntry();
        const before = entry.get_text();
        if (!this._sendToText(event))
            entry.clutter_text.insert_unichar(character);
        else
            this._textExpected = entry.get_text() === before;
    }
    _isModifierKey(symbol) {
        return (symbol >= 0xffe1 && symbol <= 0xffee) || symbol === 0xfe03;
    }
    _releaseSearchFocus() {
        if (!this._host.searchEntry)
            return;
        try {
            this._host.searchEntry.clutter_text.set_cursor_visible(false);
        }
        catch (e) { }
        this._normalizeSearchCaret(false);
        try {
            let focus = global.stage.get_key_focus();
            if (focus === this._host.searchEntry.clutter_text || focus === this._host.searchEntry)
                global.stage.set_key_focus(null);
        }
        catch (e) { }
    }
    _focusViewBoundary(mode, boundary) {
        if (mode === ViewMode.APPS && this._host.appGrid) {
            let focused = boundary === 'last'
                ? this._host.appGrid.focusLast()
                : this._host.appGrid.focusFirst();
            if (!focused) {
                // An empty catalog still owns focus; typing can start search.
                this._host.appGrid.actor.set_can_focus(true);
                global.stage.set_key_focus(this._host.appGrid.actor);
            }
            return true;
        }
        if (mode === ViewMode.WORKSPACES)
            return this._focusWorkspacesView(boundary);
        return this._focusSearchEntry();
    }
    // Captured before WorkspacesView or an app button consumes Tab. Plain Tab
    // is reserved for switching between the two main overview surfaces;
    // Ctrl+Tab, Alt+Tab and Super+Tab remain available to the desktop.
    _onStageCapturedKeyEvent(actor, event) {
        if (!this._host.visible || !this._host._shown || this._host._hideInProgress ||
            event.type() !== Clutter.EventType.KEY_PRESS)
            return false;
        let symbol = event.get_key_symbol();
        const entryMenu = this._host.searchEntry?._menu;
        if (entryMenu?.isOpen) {
            // Cinnamon leaves key focus in the entry while its Copy/Paste menu
            // is open, so the menu sees no key and the results behind it do.
            if (symbol === Clutter.KEY_Escape) {
                entryMenu.close(false);
                return true;
            }
            if (this._isModifierKey(symbol) || entryMenu.actor.contains(global.stage.get_key_focus()))
                return false;
            const back = symbol === Clutter.KEY_Up || symbol === Clutter.KEY_KP_Up ||
                symbol === Clutter.KEY_ISO_Left_Tab;
            if (back || symbol === Clutter.KEY_Down || symbol === Clutter.KEY_KP_Down ||
                symbol === Clutter.KEY_Tab) {
                entryMenu.actor.navigate_focus(null, back ? Gtk.DirectionType.UP : Gtk.DirectionType.DOWN, false);
                return true;
            }
            if (symbol === Clutter.KEY_Return || symbol === Clutter.KEY_KP_Enter ||
                symbol === Clutter.KEY_space)
                return true;
            entryMenu.close(false);
        }
        if (Main.modalCount > 1)
            return false;
        if (Extension.windowContextMenu.isContextMenuOpen())
            return false;
        if (this._host.appGrid?.isContextMenuOpen() || this._host._searchAppMenu?.isOpen())
            return false;
        // While text is being composed every key is the input method's first:
        // arrows and Space choose a candidate, Escape cancels. The same holds
        // until it answers for a letter just typed, or a quick Space would
        // overtake it. A key it leaves alone comes back flagged and follows
        // the rules below.
        const flags = Clutter.EventFlags;
        if (event.get_flags() & (flags.INPUT_METHOD ?? flags.FLAG_INPUT_METHOD ?? 0)) {
            this._textExpected = false;
        }
        else if (global.stage.get_key_focus() === this._host.searchEntry?.clutter_text &&
            (this._textExpected || this._isComposing()) && this._sendToText(event)) {
            if (!this._isModifierKey(symbol))
                this._composePending = false;
            return true;
        }
        // Escape must be classified in the capture phase. In a real Cinnamon
        // modal session Main._stageEventHandler() can consume Escape and call
        // overview.hide() before a focused Clutter.Text/app button bubbles its
        // key-press back to our stage handler. That made the alpha49 stage-only
        // regression pass while native Search/Apps still closed completely.
        // Leave popup menus first; otherwise consume only hierarchical Escape
        // steps here and let Workspaces Escape continue to Cinnamon/our bubble
        // handler so it can close the Overview normally.
        if (symbol === Clutter.KEY_Escape) {
            this._setComposePending(false);
            return this._escapeCurrentSurface();
        }
        // A dead key followed by Space commits its standalone accent. Space
        // is also a workspace activation shortcut, so consume this one event
        // at capture time and deliver it to native text input instead.
        if (this._composePending && symbol === Clutter.KEY_space) {
            this._setComposePending(false);
            let modifiers = Cinnamon.get_event_state(event);
            let shortcutModifiers = Clutter.ModifierType.CONTROL_MASK |
                Clutter.ModifierType.MOD1_MASK |
                Clutter.ModifierType.MOD4_MASK |
                Clutter.ModifierType.SUPER_MASK;
            if (modifiers & shortcutModifiers || !this._host.searchEntry)
                return false;
            this._focusSearchEntry();
            this._sendToText(event);
            return true;
        }
        // Dead keys do not yet produce a Unicode character. The stage-level
        // type-to-search path therefore cannot redirect their first press.
        // Clutter chose the old target before capture. Focus the native text
        // actor, deliver this first event once to it, then stop the original
        // event so its input method owns the whole compose sequence.
        // These are the XKB dead-key keysyms; Multi_key starts Compose input.
        if ((symbol >= 0xfe50 && symbol <= 0xfe93) || symbol === 0xff20) {
            let modifiers = Cinnamon.get_event_state(event);
            let shortcutModifiers = Clutter.ModifierType.CONTROL_MASK |
                Clutter.ModifierType.MOD1_MASK |
                Clutter.ModifierType.MOD4_MASK |
                Clutter.ModifierType.SUPER_MASK;
            if (modifiers & shortcutModifiers || !this._host.searchEntry)
                return false;
            this._setComposePending(true);
            if (global.stage.get_key_focus() === this._host.searchEntry.clutter_text)
                return false;
            this._focusSearchEntry();
            try {
                this._host.searchEntry.clutter_text.event(event, false);
                return true;
            }
            catch (e) {
                // Keep the new focus for the remaining composition sequence.
            }
            return false;
        }
        // Modifier presses may be part of a compose sequence; another real
        // key ends this one-event Space protection.
        if (this._composePending &&
            !this._isModifierKey(symbol))
            this._setComposePending(false);
        if (symbol !== Clutter.KEY_Tab &&
            symbol !== Clutter.KEY_ISO_Left_Tab)
            return false;
        // In Search, Tab walks the results from the entry. The same holds while
        // the results wait for their entrance: switching views would throw
        // away what was just typed.
        if (this._host._viewMode === ViewMode.SEARCH ||
            (this._host._searchViewPending && this._host.searchEntry?.get_text()))
            return false;
        let modifiers = Cinnamon.get_event_state(event);
        let reservedModifiers = Clutter.ModifierType.CONTROL_MASK |
            Clutter.ModifierType.MOD1_MASK |
            Clutter.ModifierType.MOD4_MASK |
            Clutter.ModifierType.SUPER_MASK;
        if (modifiers & reservedModifiers)
            return false;
        let reverse = symbol === Clutter.KEY_ISO_Left_Tab ||
            !!(modifiers & Clutter.ModifierType.SHIFT_MASK);
        let target = this._host._viewMode === ViewMode.APPS
            ? ViewMode.WORKSPACES
            : ViewMode.APPS;
        const boundary = reverse ? 'last' : 'first';
        this._host._activationController?.cancel();
        this._host._setBaseView(target, true, boundary);
        return true;
    }
    _getActiveWorkspaceModel() {
        return this._host.workspacesView?.getActiveWorkspace() ?? null;
    }
    _getWorkspacesActor() {
        return this._host.workspacesView?.actor ?? null;
    }
    // The monitor that owns the selection, or the next one with windows.
    _getActiveWorkspaceMonitor(workspace) {
        if (!workspace?._monitors.length)
            return null;
        let index = workspace.currentMonitorIndex;
        if (index < 0 || index >= workspace._monitors.length)
            index = 0;
        if (workspace._monitors[index].isEmpty()) {
            const candidate = workspace.findNextNonEmptyMonitor(index - 1, 1);
            if (candidate >= 0 && candidate < workspace._monitors.length)
                index = candidate;
        }
        return { monitor: workspace._monitors[index], index };
    }
    // Gives the Windows view key focus and prepares the visible selection.
    _focusWorkspacesView(boundary = null) {
        const actor = this._getWorkspacesActor();
        if (!actor)
            return false;
        actor.set_can_focus(true);
        actor.grab_key_focus();
        // A widget that is not mapped yet ignores grab_key_focus().
        if (global.stage.get_key_focus() !== actor)
            global.stage.set_key_focus(actor);
        const workspace = this._getActiveWorkspaceModel();
        const active = this._getActiveWorkspaceMonitor(workspace);
        if (!workspace || !active)
            return true;
        if (boundary !== null)
            workspace._keyboardNavigation = true;
        if (workspace._keyboardNavigation || workspace._activeClone?.overlay?._pointerHovered) {
            workspace.selectMonitor(active.index);
            const windowCount = active.monitor._windows.length;
            if (windowCount > 0 && boundary)
                active.monitor.selectIndex(boundary === 'first' ? 0 : windowCount - 1);
        }
        else {
            workspace.currentMonitorIndex = active.index;
            workspace._syncPassiveSelection();
        }
        return true;
    }
    _isWorkspaceNavigationKey(symbol) {
        return symbol === Clutter.KEY_Left ||
            symbol === Clutter.KEY_KP_Left ||
            symbol === Clutter.KEY_Right ||
            symbol === Clutter.KEY_KP_Right ||
            symbol === Clutter.KEY_Up ||
            symbol === Clutter.KEY_KP_Up ||
            symbol === Clutter.KEY_Down ||
            symbol === Clutter.KEY_KP_Down ||
            symbol === Clutter.KEY_Return ||
            symbol === Clutter.KEY_KP_Enter ||
            symbol === Clutter.KEY_space ||
            symbol === Clutter.KEY_Home ||
            symbol === Clutter.KEY_KP_Home ||
            symbol === Clutter.KEY_End ||
            symbol === Clutter.KEY_KP_End ||
            symbol === Clutter.KEY_Page_Up ||
            symbol === Clutter.KEY_KP_Page_Up ||
            symbol === Clutter.KEY_Page_Down ||
            symbol === Clutter.KEY_KP_Page_Down ||
            symbol === Clutter.KEY_Menu ||
            symbol === Clutter.KEY_F10 ||
            symbol === Clutter.KEY_Tab ||
            symbol === Clutter.KEY_ISO_Left_Tab;
    }
    _escapeSearchToOrigin() {
        if (!this._host.searchEntry)
            return false;
        const hasQuery = this._host.searchEntry.get_text().length > 0;
        const searchActive = this._host._viewMode === ViewMode.SEARCH ||
            this._host._searchViewPending ||
            hasQuery;
        if (!searchActive)
            return false;
        const origin = this._host._viewBeforeSearch === ViewMode.APPS
            ? ViewMode.APPS
            : ViewMode.WORKSPACES;
        // Escape is explicit navigation, so cancel the pending activation sequence and
        // every queued/asynchronous search before restoring the originating
        // base surface. _setBaseView also clears the entry without generating
        // another text-change search cycle.
        this._host._activationController?.cancel();
        this._host._setBaseView(origin, true);
        // A search that is cancelled during its 100 ms readiness window never
        // actually entered SEARCH, therefore _applyViewMode does not get the
        // SEARCH -> WORKSPACES edge that normally restores window chrome.
        if (origin === ViewMode.WORKSPACES)
            this._host.workspacesView?.setWindowOverlaysSuppressed(false);
        return true;
    }
    _escapeCurrentSurface() {
        // Escape follows the visual hierarchy instead of always closing the
        // modal Overview:
        //   Search -> the base view that started it
        //   Apps   -> Windows/Workspaces
        //   Windows/Workspaces -> close (handled by the caller)
        if (this._escapeSearchToOrigin())
            return true;
        if (this._host._viewMode === ViewMode.APPS) {
            this._host._activationController?.cancel();
            this._host._setBaseView(ViewMode.WORKSPACES, true);
            return true;
        }
        return false;
    }
    _dispatchWorkspaceKey(event) {
        const workspace = this._getActiveWorkspaceModel();
        const actor = this._getWorkspacesActor();
        if (this._host._viewMode !== ViewMode.WORKSPACES || !workspace || !actor)
            return false;
        this._focusWorkspacesView();
        try {
            return workspace._onKeyPress(actor, event) === true;
        }
        catch (e) {
            global.logWarning('Overview workspace key handler failed: ' + e);
            return false;
        }
    }
    _focusCurrentView(boundary = this._viewFocusBoundary) {
        if (!this._host._shown || !this._host._modal || Main.modalCount > 1 || this._host.searchEntry?._menu?.isOpen ||
            Extension.windowContextMenu.isContextMenuOpen() || this._host.appGrid?.isContextMenuOpen() || this._host._searchAppMenu?.isOpen())
            return false;
        if (this._host._viewMode === ViewMode.WORKSPACES)
            return this._focusWorkspacesView(boundary);
        if (this._host._viewMode === ViewMode.APPS)
            return this._focusViewBoundary(ViewMode.APPS, boundary || 'first');
        return this._focusSearchEntry();
    }
    _deleteLastSearchCharacter() {
        if (!this._host.searchEntry)
            return;
        let text = this._host.searchEntry.get_text();
        if (!text)
            return;
        let characters = Array.from(text);
        characters.pop();
        this._host.searchEntry.set_text(characters.join(''));
        this._normalizeSearchCaret(true);
    }
    _onSearchEntryKeyPress(actor, event) {
        let symbol = event.get_key_symbol();
        if (this._textDispatch)
            return false;
        const modifiers = Cinnamon.get_event_state(event);
        const shortcutModifiers = Clutter.ModifierType.CONTROL_MASK |
            Clutter.ModifierType.MOD1_MASK | Clutter.ModifierType.MOD4_MASK |
            Clutter.ModifierType.SUPER_MASK;
        const plainNavigation = !(modifiers & shortcutModifiers);
        const openContext = plainNavigation && (symbol === Clutter.KEY_Menu ||
            (symbol === Clutter.KEY_F10 &&
                !!(modifiers & Clutter.ModifierType.SHIFT_MASK)));
        let moveDown = plainNavigation && (symbol === Clutter.KEY_Down ||
            symbol === Clutter.KEY_KP_Down);
        let moveUp = plainNavigation && (symbol === Clutter.KEY_Up ||
            symbol === Clutter.KEY_KP_Up);
        const tab = plainNavigation && (symbol === Clutter.KEY_Tab || symbol === Clutter.KEY_ISO_Left_Tab) &&
            (this._host._viewMode === ViewMode.SEARCH || this._host._searchViewPending);
        if (tab) {
            const back = symbol === Clutter.KEY_ISO_Left_Tab || !!(modifiers & Clutter.ModifierType.SHIFT_MASK);
            symbol = back ? Clutter.KEY_Up : Clutter.KEY_Down;
            moveDown = !back;
            moveUp = back;
        }
        const pageDown = plainNavigation && (symbol === Clutter.KEY_Page_Down ||
            symbol === Clutter.KEY_KP_Page_Down);
        const pageUp = plainNavigation && (symbol === Clutter.KEY_Page_Up ||
            symbol === Clutter.KEY_KP_Page_Up);
        const resultBoundary = plainNavigation && (symbol === Clutter.KEY_Home ||
            symbol === Clutter.KEY_KP_Home || symbol === Clutter.KEY_End ||
            symbol === Clutter.KEY_KP_End);
        if (openContext && this._host.searchEntry) {
            // The arrows select results while the entry keeps key focus, so
            // the menu key belongs to the highlighted result. Selected text is
            // the exception: Copy and Paste act on it.
            const query = this._host.searchEntry.get_text();
            if (query && this._host._searchViewPending)
                this._host._flushSearchViewEntrance();
            if (query && this._host._viewMode === ViewMode.SEARCH &&
                !this._host.searchEntry.clutter_text.get_selection?.() &&
                this._host.searchResultsPanel?.hasSelection()) {
                // A result without actions of its own simply has no menu.
                this._host.searchResultsPanel.openSelectedContextMenu();
                return true;
            }
            this._host.searchEntry.emit('popup-menu');
            return true;
        }
        // Search view mapping is deliberately deferred while printable keys
        // are arriving. Navigation is explicit intent, so make the pending
        // surface current before interpreting the arrow.
        if ((moveDown || moveUp || pageDown || pageUp || resultBoundary) &&
            this._host._searchViewPending &&
            this._host.searchEntry && this._host.searchEntry.get_text())
            this._host._flushSearchViewEntrance();
        if (this._host._viewMode === ViewMode.SEARCH &&
            this._host.searchResultsPanel && (moveDown || moveUp || pageDown || pageUp || resultBoundary)) {
            return this._host.searchResultsPanel.navigateFromSearchEntry(symbol);
        }
        if (this._host._viewMode === ViewMode.APPS && this._host.appGrid &&
            (moveDown || moveUp || pageDown || pageUp)) {
            return moveDown || pageDown
                ? this._host.appGrid.focusFirst()
                : this._host.appGrid.focusLast();
        }
        // Until the pending Search view is on screen the windows are still
        // shown, but Space, Enter and the arrows belong to what was typed.
        if (this._host._viewMode === ViewMode.WORKSPACES &&
            this._host.workspacesView && !this._host._searchViewPending) {
            if (moveDown || moveUp)
                return this._focusWorkspacesView(moveUp ? 'last' : 'first');
            if (plainNavigation && this._isWorkspaceNavigationKey(symbol)) {
                this._focusWorkspacesView();
                return this._dispatchWorkspaceKey(event);
            }
        }
        return false;
    }
    // ──────────────────────────────────────────────────────────────────────────
    // Stage-level key handler: forward printable keys to the search entry
    // and handle Escape.
    // ──────────────────────────────────────────────────────────────────────────
    _onStageKeyPress(actor, event) {
        if (!this._host.visible || !this._host._shown || this._host._hideInProgress || Main.modalCount > 1)
            return false;
        let symbol = event.get_key_symbol();
        if (this._host.searchEntry?._menu?.isOpen)
            return false;
        if (Extension.windowContextMenu.isContextMenuOpen())
            return false;
        if (this._host.appGrid?.isContextMenuOpen() || this._host._searchAppMenu?.isOpen())
            return false;
        if (symbol === Clutter.KEY_Escape) {
            // Search -> origin, Apps -> Windows, Windows -> close. Capture
            // normally handles the first two before Cinnamon sees the key;
            // keep the same hierarchy here as a compatibility/bubble fallback.
            if (this._escapeCurrentSurface())
                return true;
            this._host.hide();
            return true;
        }
        let focusedActor = global.stage.get_key_focus();
        let workspacesActor = this._getWorkspacesActor();
        // A key that reaches the stage unhandled goes through the workspace
        // model explicitly.
        if (this._host._viewMode === ViewMode.WORKSPACES &&
            this._isWorkspaceNavigationKey(symbol) &&
            (!this._host.searchEntry || focusedActor !== this._host.searchEntry.clutter_text) &&
            (focusedActor === workspacesActor ||
                // Keyboard selection focuses the window preview itself.
                (!!focusedActor && !!workspacesActor?.contains?.(focusedActor)) ||
                focusedActor === this._host._group ||
                // Muffin names the stage itself when nothing has key focus.
                focusedActor === null || focusedActor === global.stage)) {
            return this._dispatchWorkspaceKey(event);
        }
        // Let the entry handle editing, composition and its own navigation.
        if (this._host.searchEntry &&
            focusedActor === this._host.searchEntry.clutter_text)
            return false;
        let modifiers = Cinnamon.get_event_state(event);
        let shortcutModifiers = Clutter.ModifierType.CONTROL_MASK |
            Clutter.ModifierType.MOD1_MASK |
            Clutter.ModifierType.MOD4_MASK |
            Clutter.ModifierType.SUPER_MASK;
        if (!this._host.searchEntry || (modifiers & shortcutModifiers))
            return false;
        // Backspace from a focused application/result returns to the entry and
        // edits the query, keeping the workflow fully keyboard-accessible.
        if (symbol === Clutter.KEY_BackSpace) {
            if (!this._host.searchEntry.get_text())
                return false;
            this._focusSearchEntry();
            this._deleteLastSearchCharacter();
            return true;
        }
        const character = this._printableCharacter(event);
        if (!character)
            return false;
        this._typeIntoEntry(event, character);
        return true;
    }
    // CJS marshals gunichar as a string; non-text keys return ''. Passing
    // that to insert_unichar() inserts U+0000 into the native text buffer.
    // Validate before changing focus, including the initial modifier press
    // whose state mask may not yet contain that modifier. Shift and AltGr
    // remain available for printable text in different keyboard layouts.
    _printableCharacter(event) {
        const character = event.get_key_unicode();
        if (typeof character !== 'string')
            return null;
        const codepoint = character.codePointAt(0);
        if (codepoint === undefined || codepoint < 0x20 ||
            (codepoint >= 0x7f && codepoint <= 0x9f) ||
            (codepoint >= 0xd800 && codepoint <= 0xdfff) ||
            codepoint === 0x2028 || codepoint === 0x2029 ||
            character.length !== (codepoint > 0xffff ? 2 : 1))
            return null;
        return character;
    }
    // Typing on while a result's menu is open closes it and edits the query,
    // as typing does on a focused result. The menu used its own keys already.
    typeThroughMenu(event, closeMenu) {
        const entry = this._host.searchEntry;
        const symbol = event.get_key_symbol();
        const shortcutModifiers = Clutter.ModifierType.CONTROL_MASK |
            Clutter.ModifierType.MOD1_MASK | Clutter.ModifierType.MOD4_MASK |
            Clutter.ModifierType.SUPER_MASK;
        if (!entry || Cinnamon.get_event_state(event) & shortcutModifiers ||
            symbol === Clutter.KEY_space || symbol === Clutter.KEY_Return || symbol === Clutter.KEY_KP_Enter)
            return false;
        const deadKey = (symbol >= 0xfe50 && symbol <= 0xfe93) || symbol === 0xff20;
        const character = deadKey || symbol === Clutter.KEY_BackSpace ? null : this._printableCharacter(event);
        if (!deadKey && !character && symbol !== Clutter.KEY_BackSpace)
            return false;
        closeMenu();
        if (character) {
            this._typeIntoEntry(event, character);
            return true;
        }
        this._focusSearchEntry();
        if (deadKey) {
            this._setComposePending(true);
            this._sendToText(event);
        }
        else {
            this._deleteLastSearchCharacter();
        }
        return true;
    }
};
