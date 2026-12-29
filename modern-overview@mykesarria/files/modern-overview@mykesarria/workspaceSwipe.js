"use strict";
// workspaceSwipe.js - The pointer and touchpad workspace swipe of the open
// Overview. The Windows view hands its scroll adjustment here; a pointer drag
// on empty workspace surface (or a Cinnamon 6.8 touchpad swipe) moves it and
// the result is emitted on the Overview as swipe-scroll-begin/end.
const Clutter = imports.gi.Clutter;
const Gtk = imports.gi.Gtk;
const Meta = imports.gi.Meta;
const Mainloop = imports.mainloop;
const St = imports.gi.St;
const GLib = imports.gi.GLib;
const Main = imports.ui.main;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const Lifecycle = Extension.lifecycle;
const SwipeScrollDirection = Extension.workspacesView.SwipeScrollDirection;
const SwipeScrollResult = Extension.workspacesView.SwipeScrollResult;
var WorkspaceSwipe = class WorkspaceSwipe {
    constructor(host) {
        this.adjustment = null;
        this.direction = SwipeScrollDirection.NONE;
        this.capturedEventId = 0;
        this._eventActor = null;
        this.releaseWatchId = 0;
        this.inProgress = false;
        // A Cinnamon 6.8 touchpad workspace swipe owns the pointer swipe state.
        this.tracked = false;
        this._startMs = 0;
        this._paintId = 0;
        this._pendingValue = null;
        this._threshold = 8;
        // Went past the threshold: no longer a click, wherever it is released.
        this._dragged = false;
        this._host = host;
    }
    setAdjustment(adjustment, direction) {
        if (!adjustment && this.inProgress)
            this.cancel();
        this.adjustment = adjustment;
        if (this.adjustment == null)
            this.direction = SwipeScrollDirection.NONE;
        else
            this.direction = direction;
    }
    disconnectCapture() {
        Lifecycle.removeLater(this._paintId);
        this._paintId = 0;
        this._pendingValue = null;
        if (this.releaseWatchId) {
            Mainloop.source_remove(this.releaseWatchId);
            this.releaseWatchId = 0;
        }
        if (this.capturedEventId && this._eventActor) {
            try {
                this._eventActor.disconnect(this.capturedEventId);
            }
            catch (e) { }
        }
        this.capturedEventId = 0;
        this._eventActor = null;
    }
    _finish(result, targetValue = null) {
        if (!this.inProgress)
            return;
        this.inProgress = false;
        this.tracked = false;
        this._startMs = 0;
        if (this._host._coverPane && !this._host._hideInProgress)
            this._host._coverPane.hide();
        this._host.emit('swipe-scroll-end', result, targetValue);
    }
    cancel() {
        let hadSwipe = this.inProgress || !!this.capturedEventId;
        let targetValue = null;
        if (this.adjustment) {
            let minimum = Number(this.adjustment.lower || 0);
            let maximum = Number(this.adjustment.upper -
                this.adjustment.page_size);
            targetValue = Math.round(Number(this._dragStartValue !== undefined
                ? this._dragStartValue
                : this.adjustment.value || 0));
            targetValue = Math.max(minimum, Math.min(maximum, targetValue));
        }
        this.disconnectCapture();
        if (hadSwipe)
            this._finish(SwipeScrollResult.CANCEL, targetValue);
    }
    _eventBlocks(event) {
        let source = null;
        try {
            source = event.get_source();
        }
        catch (e) { }
        while (source) {
            if (source._overviewWindowActor)
                return true;
            if (source._delegate && typeof source._delegate === 'object' &&
                'metaWindow' in source._delegate && source._delegate.metaWindow)
                return true;
            if (source === this._host.searchEntry ||
                source === this._host._viewSwitcher ||
                source === this._host.appGrid?.actor ||
                source === this._host.searchResultsPanel?.actor)
                return true;
            if (source === this._host._group)
                break;
            source = source.get_parent ? source.get_parent() : null;
        }
        return false;
    }
    _armReleaseWatch() {
        if (this.releaseWatchId)
            Mainloop.source_remove(this.releaseWatchId);
        // Captured-event is reliable for movement on this Cinnamon generation,
        // but a release can be lost when the pointer crosses reactive actors.
        // Polling the physical button state gives us an independent, bounded
        // completion path without grabbing the pointer away from the workspace.
        this.releaseWatchId = Mainloop.timeout_add(32, () => {
            if (this._host._destroyed || !this.inProgress) {
                this.releaseWatchId = 0;
                return false;
            }
            let x, y, mask;
            try {
                [x, y, mask] = global.get_pointer();
            }
            catch (e) {
                return true;
            }
            if (!(mask & Clutter.ModifierType.BUTTON1_MASK)) {
                this.releaseWatchId = 0;
                this._complete(x, y, GLib.get_monotonic_time() / 1000);
                return false;
            }
            return true;
        });
    }
    begin(event, trustedSurface = false) {
        if (!event)
            return false;
        this._host.emit('overview-background-button-press', this._host._group, event);
        if (this.direction == SwipeScrollDirection.NONE ||
            !this.adjustment ||
            event.get_button() != 1 ||
            this._host._viewMode !== 'workspaces' ||
            this._host._hideInProgress)
            return false;
        // Window clones and interactive header elements keep their own input.
        // The per-workspace drop rectangle is an explicitly trusted empty
        // surface, so it bypasses actor-ancestry heuristics that vary by theme.
        if (!trustedSurface && this._eventBlocks(event))
            return false;
        if (this.inProgress)
            return true;
        this.cancel();
        try {
            this.adjustment.remove_transition('value');
        }
        catch (e) { }
        let [stageX, stageY] = event.get_coords();
        this._dragStartX = this._dragX = stageX;
        this._dragStartY = this._dragY = stageY;
        // A swipe may interrupt the visual animation from a previous switch.
        this._dragStartValue = global.workspace_manager.get_active_workspace_index();
        this._threshold = Gtk.Settings.get_default()?.gtk_dnd_drag_threshold ?? 8;
        this._startMs = GLib.get_monotonic_time() / 1000;
        this._dragged = false;
        this.inProgress = true;
        // Capture motion at the stage, but start the gesture directly from the
        // empty workspace surface. This avoids relying on event bubbling from
        // the reactive DND drop rectangle to the Overview container.
        this._eventActor = global.stage;
        this.capturedEventId = global.stage.connect('captured-event', this._onCapturedEvent.bind(this));
        this._armReleaseWatch();
        this._host.emit('swipe-scroll-begin');
        return true;
    }
    // Cinnamon 6.8 touchpad swipes (ui/gestures/actions.js,
    // TrackedWorkspaceSwitchAction) scroll the open Overview through
    // Main.overview.workspacesView, which the bridge points here. They reuse
    // the pointer swipe: the strip follows the fingers through the scroll
    // adjustment and the workspace is activated once, on release.
    scrollBegin() {
        const adjustment = this.adjustment;
        if (!this._host.visible || this._host._hideInProgress || this._host.animationInProgress ||
            this.inProgress || !adjustment ||
            this.direction == SwipeScrollDirection.NONE ||
            this._host._viewMode !== 'workspaces')
            return null;
        const last = Math.round(Number(adjustment.upper) - Number(adjustment.page_size));
        if (!Number.isFinite(last) || last < 1)
            return null;
        try {
            adjustment.remove_transition('value');
        }
        catch (e) { }
        this._dragStartValue = global.workspace_manager.get_active_workspace_index();
        this.inProgress = true;
        this.tracked = true;
        this._host.emit('swipe-scroll-begin');
        return {
            snapPoints: Array.from({ length: last + 1 }, (_, index) => index),
            progress: Number(adjustment.value)
        };
    }
    scrollUpdate(progress) {
        const adjustment = this.adjustment;
        if (!this.tracked || !adjustment || !Number.isFinite(progress))
            return;
        const minimum = Number(adjustment.lower || 0);
        const maximum = Number(adjustment.upper) - Number(adjustment.page_size);
        adjustment.value = Math.max(minimum, Math.min(maximum, progress));
    }
    scrollEnd(target, _duration) {
        if (!this.tracked)
            return;
        // The view settles with its own workspace motion, like a pointer swipe.
        this._finish(SwipeScrollResult.SWIPE, Math.round(target));
    }
    _complete(stageX, stageY, nowMs) {
        if (!this.inProgress || !this.adjustment)
            return false;
        // Commit the last pointer position before computing the release target.
        this._flushMotion();
        let threshold = this._threshold;
        let minValue = Number(this.adjustment.lower || 0);
        let maxValue = Number(this.adjustment.upper - this.adjustment.page_size);
        let horizontal = this.direction ==
            SwipeScrollDirection.HORIZONTAL;
        let primaryDelta = horizontal
            ? stageX - this._dragStartX
            : stageY - this._dragStartY;
        let crossDelta = horizontal
            ? stageY - this._dragStartY
            : stageX - this._dragStartX;
        let direction = primaryDelta > 0 ? -1 : 1;
        if (horizontal &&
            St.Widget.get_default_direction() == St.TextDirection.RTL)
            direction *= -1;
        let difference = direction * this.adjustment.page_size;
        if (this._dragStartValue + difference > maxValue)
            difference = maxValue - this._dragStartValue;
        else if (this._dragStartValue + difference < minValue)
            difference = minValue - this._dragStartValue;
        let adjustmentDistance = Math.abs(Number(this.adjustment.value) - this._dragStartValue);
        let pageDistance = Math.abs(Number(difference));
        let progress = pageDistance > 0
            ? adjustmentDistance / pageDistance
            : 0;
        let elapsedSeconds = Math.max(0.001, (nowMs - this._startMs) / 1000);
        let velocity = Math.abs(primaryDelta) / elapsedSeconds;
        let monitor = Main.layoutManager.primaryMonitor;
        try {
            let monitorIndex = Main.layoutManager.findMonitorIndexAt(stageX, stageY);
            monitor = Main.layoutManager.monitors[monitorIndex] || monitor;
        }
        catch (e) { }
        let monitorSize = horizontal ? monitor.width : monitor.height;
        let displacementThreshold = Math.max(threshold * 3, monitorSize * 0.14);
        let moved = this._dragged || Math.abs(primaryDelta) >= threshold ||
            Math.abs(crossDelta) >= threshold;
        let shouldCommit = difference !== 0 &&
            (progress >= 0.22 ||
                Math.abs(primaryDelta) >= displacementThreshold ||
                (Math.abs(primaryDelta) >= threshold * 2 && velocity >= 650));
        let result;
        let targetValue = this._dragStartValue;
        if (!moved) {
            result = SwipeScrollResult.CLICK;
        }
        else if (shouldCommit) {
            result = SwipeScrollResult.SWIPE;
            targetValue = this._dragStartValue + difference;
        }
        else {
            result = SwipeScrollResult.CANCEL;
        }
        targetValue = Math.max(minValue, Math.min(maxValue, targetValue));
        this.disconnectCapture();
        this._finish(result, targetValue);
        return result != SwipeScrollResult.CLICK;
    }
    _onCapturedEvent(actor, event) {
        if (this._host._destroyed || !this.adjustment)
            return false;
        let stageX, stageY;
        switch (event.type()) {
            case Clutter.EventType.BUTTON_RELEASE:
                if (typeof event.get_button === 'function' && event.get_button() !== 1)
                    return false;
                [stageX, stageY] = event.get_coords();
                return this._complete(stageX, stageY, GLib.get_monotonic_time() / 1000);
            case Clutter.EventType.MOTION:
                [stageX, stageY] = event.get_coords();
                let dx = this._dragX - stageX;
                let dy = this._dragY - stageY;
                let monitorIndex = Main.layoutManager.findMonitorIndexAt(stageX, stageY);
                if (monitorIndex < 0)
                    monitorIndex = Main.layoutManager.primaryIndex;
                let monitor = Main.layoutManager.monitors[monitorIndex] ||
                    Main.layoutManager.primaryMonitor;
                this._dragX = stageX;
                this._dragY = stageY;
                if (Math.abs(stageX - this._dragStartX) < this._threshold &&
                    Math.abs(stageY - this._dragStartY) < this._threshold)
                    return true;
                this._dragged = true;
                let nextValue = Number(this._pendingValue ?? this.adjustment.value);
                let pageSize = Number(this.adjustment.page_size);
                let monitorSpan = this.direction == SwipeScrollDirection.HORIZONTAL
                    ? Number(monitor.width)
                    : Number(monitor.height);
                if (!Number.isFinite(nextValue) || !Number.isFinite(pageSize) ||
                    pageSize <= 0 || !Number.isFinite(monitorSpan) || monitorSpan <= 0) {
                    global.log('[CMO][Swipe] ignored invalid adjustment geometry');
                    return true;
                }
                if (this.direction == SwipeScrollDirection.HORIZONTAL) {
                    if (St.Widget.get_default_direction() == St.TextDirection.RTL)
                        nextValue -= (dx / monitorSpan) * pageSize;
                    else
                        nextValue += (dx / monitorSpan) * pageSize;
                }
                else {
                    nextValue += (dy / monitorSpan) * pageSize;
                }
                let minimum = Number(this.adjustment.lower);
                let maximum = Number(this.adjustment.upper) - pageSize;
                let clampedValue = Math.max(minimum, Math.min(maximum, nextValue));
                if (Number.isFinite(minimum) && Number.isFinite(maximum) &&
                    Number.isFinite(clampedValue)) {
                    this._pendingValue = clampedValue;
                    // Apply the newest position once for the next painted frame.
                    if (!this._paintId)
                        this._paintId = Meta.later_add(Meta.LaterType.BEFORE_REDRAW, () => {
                            this._paintId = 0;
                            this._flushMotion();
                            return false;
                        });
                }
                else
                    global.log('[CMO][Swipe] prevented NaN adjustment write');
                return true;
            case Clutter.EventType.ENTER:
            case Clutter.EventType.LEAVE:
                return true;
        }
        return false;
    }
    _flushMotion() {
        const value = this._pendingValue;
        this._pendingValue = null;
        if (value !== null && this.adjustment)
            this.adjustment.value = value;
    }
};
