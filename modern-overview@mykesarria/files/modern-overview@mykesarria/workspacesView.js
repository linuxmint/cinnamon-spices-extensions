"use strict";
// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
const GLib = imports.gi.GLib;
const Mainloop = imports.mainloop;
const Meta = imports.gi.Meta;
const St = imports.gi.St;
const Signals = imports.signals;
const DND = imports.ui.dnd;
const Main = imports.ui.main;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const Lifecycle = Extension.lifecycle;
const Workspace = Extension.workspace;
const Motion = Extension.constants.MOTION;
const _ = Extension.constants.translate;
var WORKSPACE_SWITCH_TIME = Motion.workspace;
// A drop is followed by Muffin's move within the next idle; anything older is
// an unrelated arrival.
const DROP_ORIGIN_LIFETIME_US = 1000 * 1000;
// The view holds key focus whenever no preview or entry does. St marks a
// focused widget with :focus and then restyles every descendant: all window
// captions, borders and close buttons. Nothing styles this view on focus,
// yet each modal push/pop of a window drag paid that restyle (~1 ms per
// caption on weak hardware). Keep the focus, skip the pseudo-class.
const QuietFocusWidget = imports.gi.GObject.registerClass({ GTypeName: 'CmoQuietFocusWidget' + GLib.get_monotonic_time() }, class CmoQuietFocusWidget extends St.Widget {
    vfunc_key_focus_in() { }
    vfunc_key_focus_out() { }
});
const STEP_US = 4000;
const WINDOW_DRAG_EDGE_DELAY = 450;
const WINDOW_DRAG_EDGE_MIN_SIZE = 28;
const WINDOW_DRAG_EDGE_MAX_SIZE = 64;
const X11_DRAG_LATE_PAINT_US = 80_000;
var SwipeScrollDirection = {
    NONE: 0,
    HORIZONTAL: 1,
    VERTICAL: 2
};
var SwipeScrollResult = {
    CANCEL: 0,
    SWIPE: 1,
    CLICK: 2
};
var WorkspacesView = class WorkspacesView {
    constructor(_overview, animateOnShowing = true, dormant = false) {
        this._overview = _overview;
        this._destroyed = false;
        this._overviewShowingId = 0;
        this._restackIdleId = 0;
        this._warmedOverlays = new WeakSet();
        this._transitionVisible = new Set();
        this._swipeVisible = new Set();
        this._swipeOffset = 0;
        // Pages are moving over more than one monitor.
        this.sliding = false;
        this._workspaceAnimationGeneration = 0;
        this._windowOverlaysSuppressed = true;
        this._paceOverlayReveal = false;
        // A pre-built scene waiting for an opening (see overviewScene.js). It keeps
        // the desktop frames it was built from: laying previews out, capturing them
        // again or sorting them for every window event of a closed Overview is
        // wasted work, and previews already in their slots cannot zoom out from
        // the desktop. The scene signature decides whether it is still usable.
        this.dormant = false;
        // A change its signature cannot tell apart happened while dormant.
        this.staleWhileDormant = false;
        this._layoutFrozen = false;
        this._symbolicMotionPreviews = false;
        this._lastActiveWorkspaceIndex = 0;
        this._workspaces = [];
        this._restackedNotifyId = 0;
        this._switchWorkspaceNotifyId = 0;
        this._nWorkspacesChangedId = 0;
        this._windowAttentionId = 0;
        this._windowUrgentId = 0;
        this._endX11DragCrossfade = null;
        this.dormant = dormant;
        try {
            this._init(animateOnShowing);
        }
        catch (error) {
            this.destroy();
            throw error;
        }
    }
    _init(animateOnShowing) {
        this.actor = new QuietFocusWidget({ style_class: 'cmo-workspaces-view', accessible_name: _('Windows') });
        // The actor itself isn't a drop target, so we don't want to pick on its area
        this.actor.set_size(0, 0);
        this.actor.connect('destroy', this._onDestroy.bind(this));
        this.actor.connect('style-changed', () => {
            let node = this.actor.get_theme_node();
            this._spacing = node.get_length('spacing');
            this._updateWorkspaceActors(false);
        });
        this.actor.connect('notify::mapped', this._onMappedChanged.bind(this));
        this._width = 0;
        this._height = 0;
        this._x = 0;
        this._y = 0;
        this._workspaceRatioSpacing = 0;
        this._spacing = 0;
        this._animating = false; // tweening
        this._scrolling = false; // swipe-scrolling
        this._animatingScroll = false; // programmatically updating the adjustment
        this._swipeStartIndex = -1;
        this._pendingSwipeCommitIndex = -1;
        this._swipeSettleGeneration = 0;
        this._swipeSettleTimeoutId = 0;
        this._dragSource = null;
        this._windowDragMonitorActive = false;
        this._windowDragMonitor = {
            dragMotion: this._onWindowDragMotion.bind(this)
        };
        this._edgeSwitchTimeoutId = 0;
        this._edgeSwitchDirection = null;
        this._edgeSwitchMonitorIndex = -1;
        this._edgeSwitchLatched = false;
        this._lastWindowDragEventTime = 0;
        this._workspaceTopologyChanging = false;
        this._layoutFrozen = false;
        // A MetaWindow keeps its identity while moving between workspaces or
        // monitors. Remember every window that already existed when this view
        // was created so a DND transfer is not mistaken for a freshly-created
        // application window. WeakSet keeps the bookkeeping lifetime-bound to
        // Muffin's MetaWindow object without growing across a long session.
        this._knownWindows = new WeakSet();
        this._dropOrigins = new Map();
        const initialWindows = global.get_window_actors();
        for (const actor of initialWindows) {
            try {
                const metaWindow = actor.get_meta_window();
                if (metaWindow)
                    this._knownWindows.add(metaWindow);
            }
            catch (e) { }
        }
        let activeWorkspaceIndex = global.workspace_manager.get_active_workspace_index();
        this._lastActiveWorkspaceIndex = activeWorkspaceIndex;
        this._workspaces = [];
        for (let i = 0; i < global.workspace_manager.n_workspaces; i++) {
            let metaWorkspace = global.workspace_manager.get_workspace_by_index(i);
            // Inactive pages need drop targets and geometry, but no clones until they enter view.
            // A dormant view captures the active one step by step, see buildStep().
            const defer = this.dormant || i !== activeWorkspaceIndex;
            this._workspaces[i] = new Workspace.Workspace(metaWorkspace, this, initialWindows, defer);
            this.actor.add_actor(this._workspaces[i].actor);
        }
        this._workspaces[activeWorkspaceIndex]?.actor.raise_top();
        // Position/scale the desktop windows and their children after the
        // workspaces have been created. This cannot be done first because
        // window movement depends on the Workspaces object being accessible
        // as an Overview member.
        if (animateOnShowing) {
            this._overviewShowingId = this._overview.connect('showing', () => {
                // Applications opened: the prepared scene goes on waiting.
                if (this.dormant)
                    return;
                this._overview.disconnect(this._overviewShowingId);
                this._overviewShowingId = 0;
                this.getActiveWorkspace()?.zoomToOverview();
            });
        }
        this._scrollAdjustment = new St.Adjustment({ value: activeWorkspaceIndex,
            lower: 0,
            page_increment: 1,
            page_size: 1,
            step_increment: 0,
            upper: this._workspaces.length });
        this._scrollAdjustment.connect('notify::value', this._onScroll.bind(this));
        this._swipeScrollBeginId = 0;
        this._swipeScrollEndId = 0;
        this._restackedNotifyId = global.display.connect('restacked', () => this._queueRestack());
        const markWindowAttention = (_display, window) => {
            for (const workspace of this._workspaces)
                for (const monitor of workspace._monitors)
                    for (const clone of monitor._windows)
                        if (clone.metaWindow === window)
                            clone.overlay?.setAttention(true);
        };
        this._windowAttentionId = global.display.connect('window-demands-attention', markWindowAttention);
        this._windowUrgentId = global.display.connect('window-marked-urgent', markWindowAttention);
        this._switchWorkspaceNotifyId = global.window_manager.connect('switch-workspace', this._activeWorkspaceChanged.bind(this));
        this._nWorkspacesChangedId = global.workspace_manager.connect('notify::n-workspaces', this._workspacesChanged.bind(this));
        this._onRestacked();
        this.actor.connect('key-press-event', this._onStageKeyPress.bind(this));
        let primary = Main.layoutManager.primaryMonitor;
        this.setGeometry(primary.x, primary.y, primary.width, primary.height, 0);
    }
    _onStageKeyPress(actor, event) {
        let activeWorkspaceIndex = global.workspace_manager.get_active_workspace_index();
        let activeWorkspace = this._workspaces[activeWorkspaceIndex];
        return activeWorkspace ? activeWorkspace._onKeyPress(actor, event) : false;
    }
    setGeometry(x, y, width, height, spacing) {
        this._width = width;
        this._height = height;
        this._x = x;
        this._y = y;
        this._workspaceRatioSpacing = spacing;
    }
    getActiveWorkspace() {
        let active = global.workspace_manager.get_active_workspace_index();
        return this._workspaces[active];
    }
    getWorkspaceByIndex(index) {
        return this._workspaces[index];
    }
    showWindowsOverlays() {
        if (this._windowOverlaysSuppressed) {
            for (const workspace of this._workspaces)
                workspace.hideWindowsOverlays();
            return;
        }
        const active = global.workspace_manager.get_active_workspace_index();
        const workspace = this._workspaces[active];
        if (workspace)
            workspace.showWindowsOverlays();
    }
    setWindowOverlaysSuppressed(suppressed) {
        const wasSuppressed = this._windowOverlaysSuppressed;
        this._windowOverlaysSuppressed = !!suppressed;
        if (this._windowOverlaysSuppressed) {
            for (const workspace of this._workspaces)
                workspace.hideWindowsOverlays();
            return;
        }
        // Lifting the opening suppression maps every caption for the first
        // time; pace that reveal across frames on slow hardware.
        this._paceOverlayReveal = wasSuppressed;
        try {
            this._updateVisibility();
        }
        finally {
            this._paceOverlayReveal = false;
        }
    }
    isDragInProgress() {
        return !!this._dragSource && DND.isDragging();
    }
    // Where a dropped window was released, in stage coordinates. The clone
    // that replaces it on another monitor or workspace starts there instead
    // of appearing in its slot while the dragged image vanishes.
    noteDropOrigin(metaWindow, origin) {
        if (!metaWindow || !(origin.width > 0) || !(origin.height > 0))
            return;
        this._dropOrigins.set(metaWindow, { ...origin, time: GLib.get_monotonic_time() });
    }
    takeDropOrigin(metaWindow) {
        const origin = this._dropOrigins.get(metaWindow);
        if (!origin)
            return null;
        this._dropOrigins.delete(metaWindow);
        // Only the arrival that follows the drop: a stale origin would make a
        // later, unrelated move fly from an old pointer position.
        return GLib.get_monotonic_time() - origin.time < DROP_ORIGIN_LIFETIME_US ? origin : null;
    }
    noteWindowArrival(metaWindow) {
        if (!metaWindow)
            return false;
        const known = this._knownWindows.has(metaWindow);
        this._knownWindows.add(metaWindow);
        return known;
    }
    beginDrag(source, eventTime = 0) {
        this._rememberWindowDragEventTime(eventTime);
        this._overview.cancelWorkspaceSwipe();
        this._dragSource = source;
        this._cancelEdgeSwitch();
        this._edgeSwitchLatched = false;
        if (!this._windowDragMonitorActive) {
            DND.addDragMonitor(this._windowDragMonitor);
            this._windowDragMonitorActive = true;
        }
        this._updateVisibility();
    }
    endDrag(source) {
        // Destroying a held clone can synchronously emit native drag-end.
        if (this._destroyed)
            return;
        if (source && this._dragSource &&
            source !== this._dragSource)
            return;
        this._removeWindowDragMonitor();
        this._dragSource = null;
        this._edgeSwitchLatched = false;
        this._lastWindowDragEventTime = 0;
        // A workspace can disappear while Muffin is finishing native DND.
        // _workspacesChanged() owns the actor reconciliation in that window;
        // do not re-enter layout from a clone's drag-end callback halfway
        // through the topology update.
        if (this._workspaceTopologyChanging) {
            this.emit('workspace-drag-ended', source?._draggable);
            return;
        }
        if (!this.actor.is_finalized()) {
            let active = global.workspace_manager.get_active_workspace_index();
            this._workspaceAnimationGeneration++;
            this._animating = false;
            this._animatingScroll = false;
            this._transitionVisible.clear();
            this._cancelScrollAdjustmentTransitions();
            this._resetWorkspaceOpacities();
            this._updateWorkspaceActors(false);
            this._updateScrollAdjustment(active);
            // The drag hid every caption; bringing them all back in the drop
            // frame costs as much as the opening reveal, so pace it the same way.
            // Clones that move after the drop keep theirs hidden until they land.
            this._paceOverlayReveal = true;
            try {
                this._updateVisibility();
            }
            finally {
                this._paceOverlayReveal = false;
            }
            this._onRestacked();
        }
        this.emit('workspace-drag-ended', source?._draggable);
    }
    _rememberWindowDragEventTime(candidate = 0) {
        let value = Number(candidate);
        if (!Number.isFinite(value) || value <= 0) {
            try {
                value = Number(global.get_current_time());
            }
            catch (e) {
                value = 0;
            }
        }
        if (Number.isFinite(value) && value > 0)
            this._lastWindowDragEventTime = Math.round(value);
    }
    _windowDragActivationTime() {
        // Edge switching is committed from a timeout, outside the original
        // pointer event. global.get_current_time() can therefore be
        // META_CURRENT_TIME (0), which makes Muffin warn and can choose the
        // wrong focus window. Prefer a fresh positive time when available and
        // otherwise reuse the last real timestamp captured from this drag.
        let current = 0;
        try {
            current = Number(global.get_current_time());
        }
        catch (e) { }
        if (Number.isFinite(current) && current > 0) {
            this._lastWindowDragEventTime = Math.round(current);
            return this._lastWindowDragEventTime;
        }
        if (Number.isFinite(this._lastWindowDragEventTime) &&
            this._lastWindowDragEventTime > 0)
            return this._lastWindowDragEventTime;
        return 0;
    }
    _removeWindowDragMonitor() {
        this._cancelEdgeSwitch();
        this._endX11DragCrossfade?.();
        if (!this._windowDragMonitorActive)
            return;
        DND.removeDragMonitor(this._windowDragMonitor);
        this._windowDragMonitorActive = false;
    }
    _cancelEdgeSwitch() {
        if (this._edgeSwitchTimeoutId) {
            Lifecycle.removeSource(this._edgeSwitchTimeoutId);
            this._edgeSwitchTimeoutId = 0;
        }
        this._edgeSwitchDirection = null;
        this._edgeSwitchMonitorIndex = -1;
    }
    _edgeDirectionAt(x, y, monitor) {
        if (y < monitor.y || y >= monitor.y + monitor.height ||
            x < monitor.x || x >= monitor.x + monitor.width)
            return null;
        let edgeSize = Math.max(Extension.constants.px(WINDOW_DRAG_EDGE_MIN_SIZE), Math.min(Extension.constants.px(WINDOW_DRAG_EDGE_MAX_SIZE), Math.round(monitor.width * 0.025)));
        if (x <= monitor.x + edgeSize)
            return Meta.MotionDirection.LEFT;
        if (x >= monitor.x + monitor.width - edgeSize)
            return Meta.MotionDirection.RIGHT;
        return null;
    }
    _onWindowDragMotion(dragEvent) {
        this._rememberWindowDragEventTime();
        if (!this._dragSource ||
            dragEvent.source !== this._dragSource ||
            !DND.isDragging()) {
            this._cancelEdgeSwitch();
            return DND.DragMotionResult.CONTINUE;
        }
        let monitorIndex = Main.layoutManager.findMonitorIndexAt(dragEvent.x, dragEvent.y);
        if (monitorIndex < 0) {
            this._cancelEdgeSwitch();
            this._edgeSwitchLatched = false;
            return DND.DragMotionResult.CONTINUE;
        }
        let monitor = Main.layoutManager.monitors[monitorIndex];
        if (!monitor) {
            this._cancelEdgeSwitch();
            return DND.DragMotionResult.CONTINUE;
        }
        let direction = this._edgeDirectionAt(dragEvent.x, dragEvent.y, monitor);
        if (direction === null) {
            this._cancelEdgeSwitch();
            this._edgeSwitchLatched = false;
            return DND.DragMotionResult.CONTINUE;
        }
        if (this._edgeSwitchLatched &&
            direction === this._edgeSwitchDirection)
            return DND.DragMotionResult.CONTINUE;
        let active = global.workspace_manager.get_active_workspace();
        let neighbor = active.get_neighbor(direction);
        if (!neighbor || neighbor === active) {
            this._cancelEdgeSwitch();
            return DND.DragMotionResult.CONTINUE;
        }
        if (this._edgeSwitchTimeoutId &&
            this._edgeSwitchDirection === direction &&
            this._edgeSwitchMonitorIndex === monitorIndex)
            return DND.DragMotionResult.CONTINUE;
        this._cancelEdgeSwitch();
        this._edgeSwitchDirection = direction;
        this._edgeSwitchMonitorIndex = monitorIndex;
        this._edgeSwitchTimeoutId = Mainloop.timeout_add(WINDOW_DRAG_EDGE_DELAY, () => {
            this._edgeSwitchTimeoutId = 0;
            if (!this._dragSource || !DND.isDragging())
                return false;
            let [pointerX, pointerY] = global.get_pointer();
            let currentMonitor = Main.layoutManager.monitors[this._edgeSwitchMonitorIndex];
            if (!currentMonitor || this._edgeSwitchDirection === null ||
                this._edgeDirectionAt(pointerX, pointerY, currentMonitor) !==
                    this._edgeSwitchDirection)
                return false;
            let current = global.workspace_manager.get_active_workspace();
            let target = current.get_neighbor(this._edgeSwitchDirection);
            if (target && target !== current) {
                target.activate(this._windowDragActivationTime());
                this._edgeSwitchLatched = true;
            }
            return false;
        });
        return DND.DragMotionResult.CONTINUE;
    }
    setLayoutFrozen(frozen) {
        const next = !!frozen;
        if (next === this._layoutFrozen)
            return;
        this._layoutFrozen = next;
        for (const workspace of this._workspaces)
            workspace.setLayoutFrozen(next);
    }
    setWindowHandoffPreviews(active) {
        const prefs = Extension.constants.preferences;
        const symbolic = active && Main.animations_enabled && prefs.animations &&
            prefs.lightweight && !prefs.livePreviews;
        if (symbolic === this._symbolicMotionPreviews)
            return;
        this._symbolicMotionPreviews = symbolic;
        for (const workspace of this._workspaces)
            for (const monitor of workspace._monitors)
                for (const clone of monitor._windows)
                    clone.setSymbolicPreview(symbolic);
    }
    hide(onWindowMotionComplete = null) {
        let activeWorkspaceIndex = global.workspace_manager.get_active_workspace_index();
        let activeWorkspace = this._workspaces[activeWorkspaceIndex];
        if (!activeWorkspace) {
            onWindowMotionComplete?.();
            return;
        }
        activeWorkspace.actor.raise_top();
        // First issue the intentional clone-to-desktop motion. Only then freeze
        // ordinary relayout so a late workarea/resize/window signal cannot
        // replace those exit targets while the animation is in flight.
        activeWorkspace.zoomFromOverview(onWindowMotionComplete);
        this.setLayoutFrozen(true);
    }
    cancelHide() {
        let activeWorkspaceIndex = global.workspace_manager.get_active_workspace_index();
        let activeWorkspace = this._workspaces[activeWorkspaceIndex];
        if (!activeWorkspace)
            return;
        this.setLayoutFrozen(false);
        activeWorkspace.cancelLeavingOverview();
        activeWorkspace.zoomToOverview();
    }
    destroy() {
        if (this._destroyed)
            return;
        this._onDestroy();
        Lifecycle.destroy(this.actor);
    }
    _disconnectHandlers() {
        Lifecycle.disconnect(this._overview, this._overviewShowingId);
        this._overviewShowingId = 0;
        Lifecycle.disconnect(global.window_manager, this._switchWorkspaceNotifyId);
        this._switchWorkspaceNotifyId = 0;
        Lifecycle.disconnect(global.workspace_manager, this._nWorkspacesChangedId);
        this._nWorkspacesChangedId = 0;
        Lifecycle.disconnect(global.display, this._restackedNotifyId);
        this._restackedNotifyId = 0;
        Lifecycle.disconnect(global.display, this._windowAttentionId);
        this._windowAttentionId = 0;
        Lifecycle.disconnect(global.display, this._windowUrgentId);
        this._windowUrgentId = 0;
    }
    _destroyWorkspaces() {
        this._removeWindowDragMonitor();
        this._dragSource = null;
        this._overview.setScrollAdjustment(null, SwipeScrollDirection.NONE);
        if (this._swipeScrollBeginId > 0) {
            Lifecycle.disconnect(this._overview, this._swipeScrollBeginId);
            this._swipeScrollBeginId = 0;
        }
        if (this._swipeScrollEndId > 0) {
            Lifecycle.disconnect(this._overview, this._swipeScrollEndId);
            this._swipeScrollEndId = 0;
        }
        for (let w = 0; w < this._workspaces.length; w++) {
            this._workspaces[w].disconnectAll();
            Lifecycle.destroy(this._workspaces[w]);
        }
        this._workspaces = [];
    }
    _scrollToActive(showAnimation) {
        let active = global.workspace_manager.get_active_workspace_index();
        this._updateWorkspaceActors(showAnimation);
        this._updateScrollAdjustment(active);
    }
    _workspaceOpacityForAdjustment(index, value) {
        const distance = Math.max(0, Math.min(1, Math.abs(index - value)));
        const presence = 1 - distance;
        // Smoothstep keeps the first/last few pixels of a mouse drag soft while
        // remaining completely position-driven (no timer lag behind the pointer).
        const easedPresence = presence * presence * (3 - 2 * presence);
        return Math.max(0, Math.min(255, Math.round(255 * easedPresence)));
    }
    _resetWorkspaceOpacities() {
        for (const workspace of this._workspaces) {
            if (!workspace.actor.is_finalized())
                workspace.actor.opacity = 255;
        }
    }
    _primeWorkspaceSwipeOpacities(anchorIndex) {
        // A hidden workspace normally rests at full opacity so ordinary
        // programmatic workspace switches can slide it in.  A pointer-driven
        // swipe is different: _updateVisibility() maps the adjacent pages as
        // soon as the gesture starts.  Prime those pages transparent before
        // they can become mapped, otherwise an occupied destination can paint
        // one full-opacity frame when the source workspace is empty.
        anchorIndex = this._normalizeScrollIndex(anchorIndex);
        for (let i = 0; i < this._workspaces.length; i++) {
            const actor = this._workspaces[i].actor;
            if (!actor.is_finalized())
                actor.opacity = i === anchorIndex ? 255 : 0;
        }
    }
    _workspaceIndexFromSignal(value) {
        if (typeof value === 'number' && Number.isFinite(value))
            return Math.round(value);
        if (value && typeof value === 'object' &&
            'index' in value && typeof value.index === 'function') {
            try {
                const index = Number(value.index());
                if (Number.isFinite(index))
                    return Math.round(index);
            }
            catch (e) { }
        }
        return -1;
    }
    _animateWorkspaceCrossfade(fromIndex, toIndex) {
        this._endX11DragCrossfade?.();
        fromIndex = this._normalizeScrollIndex(fromIndex);
        toIndex = this._normalizeScrollIndex(toIndex);
        if (fromIndex === toIndex) {
            this._animating = false;
            this._resetWorkspaceOpacities();
            this._updateWorkspaceActors(false);
            this._updateVisibility();
            return;
        }
        const source = this._workspaces[fromIndex];
        const target = this._workspaces[toIndex];
        if (!source || !target)
            return;
        const generation = ++this._workspaceAnimationGeneration;
        const duration = Main.animations_enabled && Extension.constants.preferences.animations ? Motion.workspaceDragFade : 0;
        const x11Drag = duration > 0 && !Meta.is_wayland_compositor() && this.isDragInProgress();
        const started = x11Drag ? GLib.get_monotonic_time() : 0;
        const step = this._width + this._spacing + this._workspaceRatioSpacing;
        this._transitionVisible.clear();
        this._transitionVisible.add(fromIndex);
        this._transitionVisible.add(toIndex);
        this._animating = duration > 0;
        for (const workspace of this._workspaces) {
            workspace.actor.remove_all_transitions();
            workspace.hideWindowsOverlays();
        }
        // Crossfade only the two workspace scenes; a DND-owned window in
        // uiGroup remains untouched. Pinning both scenes at x=0 keeps windows
        // from sweeping across adjacent physical displays.
        source.actor.set_position(0, 0);
        source.actor.translation_x = 0;
        target.actor.set_position(0, 0);
        target.actor.translation_x = 0;
        // Preserve the current opacity when reversing an unfinished fade.
        if (!source.actor.visible)
            source.actor.opacity = 255;
        if (!target.actor.visible)
            target.actor.opacity = duration > 0 ? 0 : 255;
        source.actor.show();
        target.actor.show();
        target.actor.raise_top();
        this._updateVisibility();
        let finished = false;
        const finish = () => {
            if (finished || generation !== this._workspaceAnimationGeneration ||
                this.actor.is_finalized())
                return;
            finished = true;
            this._animating = false;
            this._endX11DragCrossfade?.();
            this._transitionVisible.clear();
            for (let i = 0; i < this._workspaces.length; i++) {
                const actor = this._workspaces[i].actor;
                actor.remove_all_transitions();
                actor.set_position(0, 0);
                actor.translation_x = (i - toIndex) * step;
                actor.opacity = i === toIndex ? 255 : 0;
            }
            this._updateVisibility();
            // Hidden pages start the next gesture fully opaque; their fade is
            // applied only once they are mapped again.
            for (let i = 0; i < this._workspaces.length; i++) {
                if (i !== toIndex && !this._workspaces[i].actor.visible)
                    this._workspaces[i].actor.opacity = 255;
            }
        };
        if (duration === 0) {
            finish();
            return;
        }
        // Both mapped scenes own the crossfade. A compositor may complete
        // either easing first; settling the whole scene from only the target
        // callback can snap a still-visible source on a busy frame.
        let attempt = 0;
        const play = () => {
            const current = ++attempt;
            let remaining = 2;
            const participantFinished = () => {
                if (current === attempt && --remaining === 0)
                    finish();
            };
            Extension.constants.ease(source.actor, {
                opacity: 0, duration, mode: Motion.overviewExitMode, onComplete: participantFinished
            });
            Extension.constants.ease(target.actor, {
                opacity: 255, duration, mode: Motion.overviewEnterMode, onComplete: participantFinished
            });
        };
        if (x11Drag) {
            const sourceOpacity = source.actor.opacity;
            const targetOpacity = target.actor.opacity;
            this._watchX11DragCrossfade(() => {
                if (GLib.get_monotonic_time() - started < X11_DRAG_LATE_PAINT_US ||
                    finished || generation !== this._workspaceAnimationGeneration || !this.isDragInProgress() ||
                    Math.abs(source.actor.opacity - sourceOpacity) > 1 ||
                    Math.abs(target.actor.opacity - targetOpacity) > 1 ||
                    !source.actor.get_transition('opacity') || !target.actor.get_transition('opacity'))
                    return;
                // Start both timelines together if the first paint arrived late
                // with the initial pose still visible.
                attempt++;
                source.actor.remove_transition('opacity');
                target.actor.remove_transition('opacity');
                play();
            });
        }
        play();
    }
    _watchX11DragCrossfade(onFirstPaint) {
        const stage = global.stage;
        const original = global.sync_pointer;
        const previous = Object.getOwnPropertyDescriptor(global, 'sync_pointer');
        let active = true, delayed = false;
        // Cinnamon resyncs the pointer for every restack of the workspace
        // switch, which costs frames of this short fade. The held drag gets
        // real pointer events meanwhile, so one resync afterwards is enough.
        const guardedSync = () => {
            if (active && this._animating && this.isDragInProgress())
                delayed = true;
            else
                original.call(global);
        };
        let paintId = stage.connect('after-paint', () => {
            Lifecycle.disconnect(stage, paintId);
            paintId = 0;
            onFirstPaint();
        });
        this._endX11DragCrossfade = () => {
            active = false;
            this._endX11DragCrossfade = null;
            Lifecycle.disconnect(stage, paintId);
            if (global.sync_pointer === guardedSync) {
                if (previous)
                    Object.defineProperty(global, 'sync_pointer', previous);
                else
                    Reflect.deleteProperty(global, 'sync_pointer');
            }
            if (delayed)
                original.call(global);
        };
        try {
            Object.defineProperty(global, 'sync_pointer', { configurable: true, writable: true, value: guardedSync });
        }
        catch (_error) { /* Other shell integrations may own the property. */ }
    }
    // Update workspace actors parameters
    // @showAnimation: iff %true, transition between states
    _updateWorkspaceActors(showAnimation) {
        this._endX11DragCrossfade?.();
        let active = global.workspace_manager.get_active_workspace_index();
        // Conventional multi-monitor switches crossfade in
        // _activeWorkspaceChanged; slides remain restricted to one monitor.
        if (!this._scrolling)
            this._resetWorkspaceOpacities();
        this._animating = showAnimation && Main.layoutManager.monitors.length < 2 &&
            Main.animations_enabled && Extension.constants.preferences.animations;
        const step = this._width + this._spacing + this._workspaceRatioSpacing;
        if (this._scrolling)
            this._swipeOffset = -active * step;
        this._transitionVisible.clear();
        if (this._animating) {
            // Only paint pages whose movement crosses the viewport. Distant
            // workspaces need not composite all their live windows per frame.
            this._workspaces.forEach((workspace, index) => {
                const from = Number(workspace.actor.x) + (Number(workspace.actor.translation_x) || 0);
                const to = (index - active) * step;
                if (Math.min(from, to) < step && Math.max(from, to) > -step)
                    this._transitionVisible.add(index);
            });
            this._transitionVisible.add(active);
            for (const index of this._transitionVisible)
                this._workspaces[index].ensureMaterialized();
        }
        const generation = ++this._workspaceAnimationGeneration;
        const animate = this._animating;
        let remaining = this._transitionVisible.size;
        // Make crossing pages mapped before starting their native transitions.
        // An unmapped actor can complete easing synchronously in Clutter, so
        // never let a distant hidden page own completion for visible pages.
        this._updateVisibility();
        for (let w = 0; w < this._workspaces.length; w++) {
            const workspace = this._workspaces[w];
            workspace.actor.remove_all_transitions();
            const targetX = (w - active) * step;
            if (animate && this._transitionVisible.has(w)) {
                const visualX = Number(workspace.actor.x) + (Number(workspace.actor.translation_x) || 0);
                if (workspace.actor.x !== 0) {
                    workspace.actor.set_position(0, 0);
                    workspace.actor.translation_x = visualX;
                }
                Extension.constants.ease(workspace.actor, {
                    translation_x: targetX, duration: WORKSPACE_SWITCH_TIME, mode: Motion.moveMode,
                    onComplete: () => {
                        if (generation !== this._workspaceAnimationGeneration ||
                            this.actor.is_finalized())
                            return;
                        if (--remaining === 0) {
                            this._animating = false;
                            this._updateVisibility();
                        }
                    }
                });
            }
            else if (!workspace.actor.is_finalized()) {
                workspace.actor.set_position(0, 0);
                workspace.actor.translation_x = targetX;
            }
        }
    }
    _updateVisibility() {
        let active = global.workspace_manager.get_active_workspace_index();
        const windowDragActive = this.isDragInProgress();
        this._swipeVisible.clear();
        if (!this._scrolling && !this._animating)
            this._setSliding(false);
        for (let w = 0; w < this._workspaces.length; w++) {
            let workspace = this._workspaces[w];
            workspace.setPreviewInputEnabled(!this._windowOverlaysSuppressed &&
                !this._animating && !this._scrolling && !windowDragActive && w === active);
            if (this._windowOverlaysSuppressed) {
                workspace.hideWindowsOverlays();
                workspace.actor.visible = (w == active);
            }
            else if (this._animating || this._scrolling) {
                workspace.hideWindowsOverlays();
                workspace.actor.visible = this._scrolling
                    ? Math.abs(w - this._scrollAdjustmentValue()) <= 1
                    : this._transitionVisible.has(w);
            }
            else if (!workspace.actor.is_finalized()) {
                if (windowDragActive || w !== active)
                    workspace.hideWindowsOverlays();
                else
                    workspace.showWindowsOverlays(this._paceOverlayReveal);
                workspace.actor.visible = (w == active);
            }
            if (this._scrolling && workspace.actor.visible)
                this._swipeVisible.add(w);
        }
    }
    _updateScrollAdjustment(index) {
        if (this._scrolling || !this._scrollAdjustment)
            return;
        // Workspace actors own programmatic motion. Set the logical index
        // once since _onScroll ignores notifications during this update.
        this._animatingScroll = true;
        try {
            this._cancelScrollAdjustmentTransitions();
            this._setScrollAdjustmentValue(index, 'workspace-sync');
        }
        finally {
            this._animatingScroll = false;
        }
        let active = global.workspace_manager.get_active_workspace_index();
        if (this._workspaces[active])
            this._workspaces[active].zoomToOverview();
    }
    _workspacesChanged() {
        if (this.actor.is_finalized())
            return;
        // Removing one workspace and adding another restores the count, but not
        // the workspaces this scene was built for.
        if (this.dormant) {
            this.staleWhileDormant = true;
            return;
        }
        // Workspace topology is allowed to change while Overview is open
        // (dynamic workspaces, settings changes, window moves). Any gesture
        // or native easing that still references the old actor list must be
        // retired before actors are destroyed or appended.
        this._workspaceTopologyChanging = true;
        this._endX11DragCrossfade?.();
        this._overview.cancelWorkspaceSwipe();
        this._workspaceAnimationGeneration++;
        this._cancelEdgeSwitch();
        this._cancelSwipeSettle(false);
        this._cancelScrollAdjustmentTransitions();
        this._transitionVisible.clear();
        this._animating = false;
        this._animatingScroll = false;
        this._scrolling = false;
        this._swipeStartIndex = -1;
        this._pendingSwipeCommitIndex = -1;
        try {
            let removedCount = 0;
            this._workspaces.slice().forEach((workspace, i) => {
                let metaWorkspace = global.workspace_manager.get_workspace_by_index(i - removedCount);
                if (workspace.metaWorkspace != metaWorkspace) {
                    workspace.actor.remove_all_transitions();
                    workspace.destroy();
                    this._workspaces.splice(i - removedCount, 1);
                    ++removedCount;
                }
            });
            while (global.workspace_manager.n_workspaces > this._workspaces.length) {
                let lastWs = global.workspace_manager.get_workspace_by_index(this._workspaces.length);
                let workspace = new Workspace.Workspace(lastWs, this, undefined, true);
                const templateMonitors = this._workspaces[0]?._monitors;
                if (templateMonitors) {
                    workspace._monitors.forEach((monitor, index) => {
                        const template = templateMonitors[index];
                        if (template)
                            monitor.setGeometry(template._x, template._y, template._width, template._height, template._margin);
                    });
                }
                // New pages are staged hidden. This prevents a dynamic
                // occupied workspace from painting at opacity 255 before the
                // active index and adjustment have been reconciled.
                workspace.actor.opacity = 0;
                workspace.actor.visible = false;
                this._workspaces.push(workspace);
                this.actor.add_actor(workspace.actor);
                workspace.setLayoutFrozen(this._layoutFrozen);
            }
            this._setScrollAdjustmentUpper(this._workspaces.length);
            const active = this._normalizeScrollIndex(global.workspace_manager.get_active_workspace_index());
            this._lastActiveWorkspaceIndex = active;
            this._workspaces[active]?.ensureMaterialized(true);
            this._animatingScroll = true;
            try {
                this._setScrollAdjustmentValue(active, 'workspace-topology');
            }
            finally {
                this._animatingScroll = false;
            }
            this._resetWorkspaceOpacities();
            this._updateWorkspaceActors(false);
        }
        finally {
            this._workspaceTopologyChanging = false;
        }
        // Destroying a workspace may also destroy the DND source. Release the
        // monitor if native DND has already ended; otherwise keep the held
        // actor under the pointer and let drag-end perform normal cleanup.
        if (this._dragSource && !DND.isDragging()) {
            this._removeWindowDragMonitor();
            this._dragSource = null;
            this._lastWindowDragEventTime = 0;
        }
        this._updateVisibility();
    }
    _activeWorkspaceChanged(wm, from, to, direction) {
        // Cinnamon's window manager shows the OSD for native workspace changes.
        if (this._scrolling)
            return;
        // A hidden spare scene is stale once the active workspace changes:
        // its signature records the active index, so the Overview rebuilds it
        // at idle. Materializing its pages here only adds clone builds to
        // Cinnamon's own switch animation (28 ms on the Mint 27 test machine).
        if (this.dormant || this._overview.workspacesView !== this)
            return;
        let active = global.workspace_manager.get_active_workspace_index();
        let previous = this._workspaceIndexFromSignal(from);
        if (previous < 0 || previous >= this._workspaces.length)
            previous = this._lastActiveWorkspaceIndex;
        this._lastActiveWorkspaceIndex = active;
        this._workspaces[previous]?.ensureMaterialized(true);
        this._workspaces[active]?.ensureMaterialized(true);
        if (previous !== active) {
            // The page that leaves would take key focus with it and drop it.
            const focus = global.stage.get_key_focus();
            if (focus && this._workspaces[previous]?.actor.contains(focus))
                this.actor.grab_key_focus();
            const name = Main.getWorkspaceName?.(active) || '';
            Extension.constants.announce(this.actor, this._workspaces[active]?.isEmpty() ? [name, _('No open windows')].filter(Boolean).join(', ') : name);
        }
        if (this._pendingSwipeCommitIndex === active) {
            this._pendingSwipeCommitIndex = -1;
            return;
        }
        this._pendingSwipeCommitIndex = -1;
        if (previous !== active && (this.isDragInProgress() ||
            Main.layoutManager.monitors.length > 1)) {
            // DND and conventional multi-monitor switches share the fade;
            // keep the logical adjustment synchronous with the active page.
            this._updateScrollAdjustment(active);
            this._animateWorkspaceCrossfade(previous, active);
            return;
        }
        this._scrollToActive(true);
    }
    _onDestroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._workspaceAnimationGeneration++;
        if (this._restackIdleId)
            Lifecycle.removeSource(this._restackIdleId);
        this._restackIdleId = 0;
        this._cancelSwipeSettle(false);
        this._removeWindowDragMonitor();
        this._dragSource = null;
        this._lastWindowDragEventTime = 0;
        this._pendingSwipeCommitIndex = -1;
        this._scrollAdjustment?.run_dispose();
        this._disconnectHandlers();
        this._destroyWorkspaces();
    }
    _onMappedChanged() {
        if (this._destroyed)
            return;
        if (this.actor.mapped) {
            let direction = SwipeScrollDirection.HORIZONTAL;
            this._overview.setScrollAdjustment(this._scrollAdjustment, direction);
            if (this._swipeScrollBeginId === 0) {
                this._swipeScrollBeginId = this._overview.connect('swipe-scroll-begin', this._swipeScrollBegin.bind(this));
            }
            if (this._swipeScrollEndId === 0) {
                // Cinnamon's public GObject signal only carries the result.
                this._swipeScrollEndId = this._overview.connect('swipe-scroll-end', this._swipeScrollEnd.bind(this));
            }
            return;
        }
        // WorkspacesView is repeatedly hidden for Apps/Search. Cancel while
        // our handlers are still connected, then disconnect so remapping cannot
        // accumulate duplicate listeners or leave _scrolling stuck at true.
        this._overview.setScrollAdjustment(null, SwipeScrollDirection.NONE);
        if (this._swipeScrollBeginId > 0) {
            Lifecycle.disconnect(this._overview, this._swipeScrollBeginId);
            this._swipeScrollBeginId = 0;
        }
        if (this._swipeScrollEndId > 0) {
            Lifecycle.disconnect(this._overview, this._swipeScrollEndId);
            this._swipeScrollEndId = 0;
        }
        this._cancelSwipeSettle(true);
        this._scrolling = false;
        this._animatingScroll = false;
        this._swipeStartIndex = -1;
        this._pendingSwipeCommitIndex = -1;
    }
    _cancelScrollAdjustmentTransitions() {
        if (!this._scrollAdjustment)
            return;
        try {
            this._scrollAdjustment.remove_transition('value');
        }
        catch (e) {
            global.logError('Unable to cancel Overview scroll adjustment transition', e);
        }
    }
    _normalizeScrollIndex(index) {
        let fallback = global.workspace_manager.get_active_workspace_index();
        let numeric = Number(index);
        if (!Number.isFinite(numeric))
            numeric = fallback;
        let last = Math.max(0, this._workspaces.length - 1);
        return Math.max(0, Math.min(last, numeric));
    }
    _setScrollAdjustmentUpper(value) {
        if (!this._scrollAdjustment)
            return false;
        let upper = Number(value);
        if (!Number.isFinite(upper) || upper < 1)
            upper = 1;
        upper = Math.max(1, Math.round(upper));
        try {
            this._scrollAdjustment.upper = upper;
            return true;
        }
        catch (e) {
            global.logError('Unable to set Overview scroll adjustment upper bound', e);
            return false;
        }
    }
    _scrollAdjustmentValue() {
        if (!this._scrollAdjustment)
            return this._normalizeScrollIndex(global.workspace_manager.get_active_workspace_index());
        const value = Number(this._scrollAdjustment.value);
        return Number.isFinite(value)
            ? this._normalizeScrollIndex(value)
            : this._normalizeScrollIndex(global.workspace_manager.get_active_workspace_index());
    }
    _setScrollAdjustmentValue(value, reason) {
        if (!this._scrollAdjustment)
            return false;
        let safeValue = this._normalizeScrollIndex(value);
        if (!Number.isFinite(safeValue)) {
            try {
                global.log('[CMO][DND] refused non-finite scroll adjustment reason=' +
                    String(reason || 'unknown'));
            }
            catch (e) { }
            return false;
        }
        try {
            this._scrollAdjustment.value = safeValue;
            return true;
        }
        catch (e) {
            global.logError('Unable to set Overview scroll adjustment (' +
                String(reason || 'unknown') + ')', e);
            return false;
        }
    }
    _syncSwipePosition(index) {
        index = this._normalizeScrollIndex(index);
        this._animating = false;
        this._animatingScroll = true;
        try {
            this._cancelScrollAdjustmentTransitions();
            this._setScrollAdjustmentValue(index, 'swipe-sync');
        }
        finally {
            this._animatingScroll = false;
        }
        this._resetWorkspaceOpacities();
        if (this._scrolling)
            this._primeWorkspaceSwipeOpacities(index);
        this._updateWorkspaceActors(false);
        this._updateVisibility();
    }
    _cancelSwipeSettle(snapToActive) {
        this._endX11DragCrossfade?.();
        if (this._swipeSettleTimeoutId) {
            Lifecycle.removeSource(this._swipeSettleTimeoutId);
            this._swipeSettleTimeoutId = 0;
        }
        this._swipeSettleGeneration++;
        this._workspaceAnimationGeneration++;
        for (let workspace of this._workspaces)
            workspace.actor.remove_all_transitions();
        this._animating = false;
        if (snapToActive) {
            let active = global.workspace_manager.get_active_workspace_index();
            this._syncSwipePosition(active);
        }
    }
    _animateSwipeSettle(startPositions, targetIndex) {
        this._cancelSwipeSettle(false);
        this._workspaces[targetIndex]?.ensureMaterialized();
        let generation = ++this._swipeSettleGeneration;
        let duration = Main.animations_enabled && Extension.constants.preferences.animations ? Motion.swipeSettle : 0;
        const completionTime = Extension.constants.animationTime(duration);
        let spacing = this._width + this._spacing +
            this._workspaceRatioSpacing;
        this._animating = completionTime > 0;
        let finished = false;
        const participants = new Set();
        for (let i = 0; i < this._workspaces.length; i++) {
            const actor = this._workspaces[i].actor;
            if (actor.visible || Math.abs(i - targetIndex) <= 1)
                participants.add(i);
        }
        participants.add(targetIndex);
        this._transitionVisible.clear();
        for (const index of participants)
            this._transitionVisible.add(index);
        let finish = () => {
            if (finished || generation !== this._swipeSettleGeneration)
                return;
            finished = true;
            if (this._swipeSettleTimeoutId) {
                Lifecycle.removeSource(this._swipeSettleTimeoutId);
                this._swipeSettleTimeoutId = 0;
            }
            this._animating = false;
            this._transitionVisible.clear();
            for (let i = 0; i < this._workspaces.length; i++) {
                let actor = this._workspaces[i].actor;
                actor.remove_all_transitions();
                actor.set_position(0, 0);
                actor.translation_x = (i - targetIndex) * spacing;
                actor.opacity = i === targetIndex ? 255 : 0;
            }
            this._updateVisibility();
            // Once non-active pages are hidden, restore their baseline opacity
            // so the next drag can reveal them progressively from a clean state.
            for (let i = 0; i < this._workspaces.length; i++) {
                if (i !== targetIndex && !this._workspaces[i].actor.visible)
                    this._workspaces[i].actor.opacity = 255;
            }
        };
        let remaining = participants.size;
        const onParticipantComplete = () => {
            if (generation !== this._swipeSettleGeneration || finished)
                return;
            if (--remaining <= 0)
                finish();
        };
        for (let i = 0; i < this._workspaces.length; i++) {
            let workspace = this._workspaces[i];
            let actor = workspace.actor;
            let finalX = (i - targetIndex) * spacing;
            let startX = Number(startPositions[i]);
            if (!isFinite(startX))
                startX = Number(actor.x) + (Number(actor.translation_x) || 0);
            actor.remove_all_transitions();
            actor.set_position(0, 0);
            actor.translation_x = startX;
            workspace.hideWindowsOverlays();
            if (!participants.has(i)) {
                actor.visible = false;
                actor.opacity = 255;
                actor.translation_x = finalX;
                continue;
            }
            const finalOpacity = i === targetIndex ? 255 : 0;
            // Hidden participants must be staged before mapping.  In
            // particular, a target workspace with windows must never become
            // visible at its normal resting opacity (255) for one frame and
            // only then start fading.
            if (!actor.visible)
                actor.opacity = 0;
            actor.show();
            if (completionTime === 0) {
                actor.translation_x = finalX;
                actor.opacity = finalOpacity;
                continue;
            }
            Extension.constants.ease(actor, {
                translation_x: finalX,
                opacity: finalOpacity,
                duration: duration,
                mode: Motion.moveMode,
                onComplete: onParticipantComplete
            });
        }
        if (completionTime === 0) {
            finish();
            return;
        }
        this._swipeSettleTimeoutId = Mainloop.timeout_add(completionTime + 140, () => {
            this._swipeSettleTimeoutId = 0;
            finish();
            return false;
        });
    }
    _swipeScrollBegin() {
        // Mark the logical gesture active before optional animation
        // cleanup. A missing transition API on St.Adjustment must never leave
        // the WorkspacesView believing no swipe is in progress.
        this._scrolling = true;
        this._swipeStartIndex =
            global.workspace_manager.get_active_workspace_index();
        this._pendingSwipeCommitIndex = -1;
        this._animatingScroll = false;
        this._cancelSwipeSettle(true);
        this._cancelScrollAdjustmentTransitions();
    }
    _swipeScrollEnd(overview, result, requestedValue = null) {
        // Topology reconciliation owns the new active page; the cancelled
        // gesture still refers to the old workspace identities and bounds.
        if (this._workspaceTopologyChanging)
            return;
        const step = this._width + this._spacing + this._workspaceRatioSpacing;
        // Hidden pages keep their actor positions during motion. A page that
        // joins the settle starts at its logical position in the same strip.
        let startPositions = this._workspaces.map((workspace, index) => this._scrolling && !this._swipeVisible.has(index)
            ? index * step + this._swipeOffset
            : Number(workspace.actor.x) + (Number(workspace.actor.translation_x) || 0));
        let requestedIndex = requestedValue !== null && Number.isFinite(requestedValue)
            ? Math.round(requestedValue)
            : Math.round(this._scrollAdjustmentValue());
        if ((result === SwipeScrollResult.CANCEL ||
            result === SwipeScrollResult.CLICK) &&
            this._swipeStartIndex >= 0)
            requestedIndex = this._swipeStartIndex;
        // Never carry a fractional adjustment into the next gesture.
        if (!Number.isFinite(requestedIndex))
            requestedIndex = global.workspace_manager.get_active_workspace_index();
        let targetIndex = Math.max(0, Math.min(this._workspaces.length - 1, requestedIndex));
        let activeIndex = global.workspace_manager.get_active_workspace_index();
        // Commit the logical state synchronously. Visual settling is separate
        // and may be interrupted without leaving input locked or the
        // adjustment between pages.
        this._scrolling = false;
        this._animatingScroll = true;
        try {
            this._cancelScrollAdjustmentTransitions();
            this._setScrollAdjustmentValue(targetIndex, 'swipe-commit');
            if (targetIndex !== activeIndex) {
                this._pendingSwipeCommitIndex = targetIndex;
                this._workspaces[targetIndex].metaWorkspace.activate(global.get_current_time());
            }
            else {
                this._pendingSwipeCommitIndex = -1;
            }
        }
        catch (e) {
            this._pendingSwipeCommitIndex = -1;
            global.logError('Unable to commit Overview workspace swipe', e);
            // A failed Meta.Workspace activation must not leave the visual
            // strip on a workspace that never became active.
            targetIndex = activeIndex;
            try {
                this._setScrollAdjustmentValue(targetIndex, 'swipe-recovery');
            }
            catch (snapError) {
                global.logError('Unable to snap Overview scroll adjustment', snapError);
            }
        }
        finally {
            this._animatingScroll = false;
            this._scrolling = false;
            this._swipeStartIndex = -1;
        }
        try {
            this._animateSwipeSettle(startPositions, targetIndex);
        }
        catch (e) {
            global.logError('Unable to animate Overview workspace settle', e);
            this._syncSwipePosition(targetIndex);
        }
        if (result === SwipeScrollResult.CLICK) {
            let active = global.workspace_manager.get_active_workspace_index();
            this._workspaces[active]?.ensureMaterialized(true);
            if (this._workspaces[active]?.isEmpty())
                this._overview.hide();
        }
    }
    _queueRestack() {
        if (this.dormant || this._restackIdleId || this.isDragInProgress())
            return;
        this._restackIdleId = Mainloop.idle_add(() => {
            this._restackIdleId = 0;
            if (!this.actor.is_finalized())
                this._onRestacked();
            return false;
        });
    }
    // Capture the windows of the active workspace for STEP_US, so preparing a
    // scene with many windows never holds the desktop (150 ms for 40 windows in
    // one pass). Returns whether windows are left.
    buildStep() {
        return this._workspaces[this._lastActiveWorkspaceIndex]
            ?.materializeStep(GLib.get_monotonic_time() + STEP_US) ?? false;
    }
    // Resolve the style and size of one window's caption and close button
    // while this pre-built view is still hidden; the opening lays out every
    // window in its first frame and otherwise measures them all there.
    // Returns whether a window was left to prepare.
    warmStep() {
        for (const workspace of this._workspaces) {
            for (const monitor of workspace._monitors) {
                for (const { overlay } of monitor._windows) {
                    if (!overlay || this._warmedOverlays.has(overlay))
                        continue;
                    this._warmedOverlays.add(overlay);
                    overlay.chromeHeights();
                    return true;
                }
            }
        }
        return false;
    }
    // An opening adopts this pre-built scene: catch up with what it ignored
    // while dormant. The permanent slot order comes from the current stacking,
    // as the constructor takes it for a fresh view.
    wake(animateOnShowing) {
        this.dormant = false;
        if (!animateOnShowing) {
            Lifecycle.disconnect(this._overview, this._overviewShowingId);
            this._overviewShowingId = 0;
        }
        this.getActiveWorkspace()?.ensureMaterialized(false);
        for (const workspace of this._workspaces) {
            for (const monitor of workspace._monitors) {
                for (const clone of monitor._windows) {
                    clone.captureHeldRefresh();
                    clone.overlay?.syncAttention();
                }
            }
            workspace.resetStackOrder();
        }
        this._onRestacked();
    }
    _onRestacked() {
        if (this._restackIdleId)
            Lifecycle.removeSource(this._restackIdleId);
        this._restackIdleId = 0;
        // The held clone is temporarily reparented and no longer shares its siblings.
        if (this.isDragInProgress())
            return;
        const stackIndices = this._getStackIndices(global.get_window_actors());
        for (const workspace of this._workspaces)
            workspace.syncStacking(stackIndices);
    }
    _getStackIndices(stack) {
        const stackIndices = {};
        for (let i = stack.length - 1; i >= 0; i--) {
            // A compositor actor can disappear between get_window_actors()
            // and this coalesced restack callback. Skip transient/destroyed
            // entries instead of dereferencing a missing MetaWindow.
            let metaWindow = null;
            try {
                metaWindow = stack[i]?.get_meta_window?.();
            }
            catch (e) { }
            if (!metaWindow || typeof metaWindow.get_stable_sequence !== 'function')
                continue;
            let sequence = NaN;
            try {
                sequence = Number(metaWindow.get_stable_sequence());
            }
            catch (e) { }
            if (Number.isFinite(sequence))
                stackIndices[sequence] = stack.length - 1 - i;
        }
        return stackIndices;
    }
    // A page that slides past the edge of its monitor crosses the others, where
    // its "No open windows" would show among theirs, cut in two by the edge.
    _setSliding(sliding) {
        if (this.sliding === sliding)
            return;
        this.sliding = sliding;
        for (const workspace of this._workspaces)
            workspace.updateEmptyPlaceholders();
    }
    _updateSwipeActors(value, upper) {
        if (upper <= 1)
            return;
        if (Main.layoutManager.monitors.length > 1)
            this._setSliding(true);
        const step = this._width + this._spacing + this._workspaceRatioSpacing;
        const offset = -(value / (upper - 1)) * (this._workspaces.length - 1) * step;
        if (!Number.isFinite(offset))
            return;
        this._swipeOffset = offset;
        const first = Math.max(0, Math.ceil(value - 1));
        const last = Math.min(this._workspaces.length - 1, Math.floor(value + 1));
        for (const index of this._swipeVisible) {
            if (index >= first && index <= last)
                continue;
            const actor = this._workspaces[index].actor;
            actor.opacity = 0;
            actor.hide();
            this._swipeVisible.delete(index);
        }
        for (let index = first; index <= last; index++) {
            const workspace = this._workspaces[index];
            const actor = workspace.actor;
            const opacity = this._workspaceOpacityForAdjustment(index, value);
            if (opacity > 0)
                workspace.ensureMaterialized();
            workspace.hideWindowsOverlays();
            // Set paint translation and opacity before mapping an entering page.
            actor.translation_x = index * step + offset - Number(actor.x || 0);
            actor.opacity = opacity;
            if (!this._swipeVisible.has(index)) {
                actor.show();
                this._swipeVisible.add(index);
            }
        }
    }
    // sync the workspaces' positions to the value of the scroll adjustment
    // and change the active workspace if appropriate
    _onScroll(adj) {
        if (this._animatingScroll)
            return;
        let adjustmentValue = Number(adj.value);
        let adjustmentUpper = Number(adj.upper);
        if (!Number.isFinite(adjustmentValue) ||
            !Number.isFinite(adjustmentUpper) || adjustmentUpper <= 0) {
            this._animatingScroll = true;
            try {
                this._cancelScrollAdjustmentTransitions();
                this._setScrollAdjustmentValue(global.workspace_manager.get_active_workspace_index(), 'invalid-notify-recovery');
                global.log('[CMO][DND] recovered invalid scroll adjustment notify');
            }
            finally {
                this._animatingScroll = false;
            }
            return;
        }
        // A held gesture moves only the visual strip. The active workspace
        // commits once on release, after the pointer no longer owns the swipe.
        if (this._scrolling) {
            this._updateSwipeActors(adjustmentValue, adjustmentUpper);
            return;
        }
        let active = global.workspace_manager.get_active_workspace_index();
        let current = Math.max(0, Math.min(this._workspaces.length - 1, Math.round(adjustmentValue)));
        if (active != current) {
            let metaWorkspace = this._workspaces[current].metaWorkspace;
            metaWorkspace.activate(global.get_current_time());
        }
        let last = this._workspaces.length - 1;
        let firstWorkspaceX = Number(this._workspaces[0].actor.x) + (Number(this._workspaces[0].actor.translation_x) || 0);
        let lastWorkspaceX = Number(this._workspaces[last].actor.x) + (Number(this._workspaces[last].actor.translation_x) || 0);
        let workspacesWidth = lastWorkspaceX - firstWorkspaceX;
        if (adjustmentUpper == 1 || !Number.isFinite(workspacesWidth))
            return;
        let currentX = firstWorkspaceX;
        let newX = -adjustmentValue / (adjustmentUpper - 1) * workspacesWidth;
        if (!Number.isFinite(newX) || !Number.isFinite(currentX))
            return;
        let dx = newX - currentX;
        for (let i = 0; i < this._workspaces.length; i++) {
            const workspace = this._workspaces[i];
            const distance = Math.abs(i - adjustmentValue);
            const opacity = this._workspaceOpacityForAdjustment(i, adjustmentValue);
            workspace.hideWindowsOverlays();
            // Stage paint translation and alpha while the page is still hidden, then
            // map it.  Reversing this order is visible on a transition from an
            // empty workspace to an occupied one: the destination can flash at
            // opacity 255 before the first fractional swipe value is painted.
            workspace.actor.translation_x = (Number(workspace.actor.translation_x) || 0) + dx;
            workspace.actor.opacity = opacity;
            if (opacity > 0)
                workspace.ensureMaterialized();
            workspace.actor.visible = distance <= 1;
        }
    }
};
Signals.addSignalMethods(WorkspacesView.prototype);
