"use strict";
// windowClone.js - A window preview: the live clone, its privacy blur, hover scale and drag.
const Clutter = imports.gi.Clutter;
const GLib = imports.gi.GLib;
const Gtk = imports.gi.Gtk;
const Mainloop = imports.mainloop;
const Meta = imports.gi.Meta;
const Cinnamon = imports.gi.Cinnamon;
const Signals = imports.signals;
const DND = imports.ui.dnd;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const Lifecycle = Extension.lifecycle;
const Constants = Extension.constants;
const WindowUtils = imports.misc.windowUtils;
const WindowMenu = Extension.windowContextMenu;
const liveClones = new Set();
let symbolicPreviewColor = null;
// Dense separable Gaussian avoids the repeated sharp copies of sparse box sampling.
const PrivacyBlur = imports.gi.GObject.registerClass({ GTypeName: 'CmoPrivacyBlur' + GLib.get_monotonic_time() }, class CmoPrivacyBlur extends Cinnamon.GLSLEffect {
    constructor() {
        super(...arguments);
        this._stepX = -1;
        this._stepY = -1;
    }
    setDirection(horizontal, width = 300, height = 200) {
        // Keep softness independent of preview size.
        const step = 0.3 * Constants.preferences.blurLevel;
        const x = horizontal ? step / Math.max(1, width) : 0;
        const y = horizontal ? 0 : step / Math.max(1, height);
        if (x === this._stepX && y === this._stepY)
            return;
        this._stepX = x;
        this._stepY = y;
        this.set_uniform_float(this.get_uniform_location('blur_step'), 2, [x, y]);
    }
    vfunc_build_pipeline() {
        this.add_glsl_snippet(Cinnamon.SnippetHook.FRAGMENT, 'uniform vec2 blur_step;', `
            vec2 uv = cogl_tex_coord_in[0].xy;
            vec4 blurred = texture2D(cogl_sampler0, uv) * 0.115697629;
            blurred += texture2D(cogl_sampler0, clamp(uv + blur_step * 1.469425949, vec2(0.0), vec2(1.0))) * 0.209339965;
            blurred += texture2D(cogl_sampler0, clamp(uv - blur_step * 1.469425949, vec2(0.0), vec2(1.0))) * 0.209339965;
            blurred += texture2D(cogl_sampler0, clamp(uv + blur_step * 3.429053399, vec2(0.0), vec2(1.0))) * 0.140343474;
            blurred += texture2D(cogl_sampler0, clamp(uv - blur_step * 3.429053399, vec2(0.0), vec2(1.0))) * 0.140343474;
            blurred += texture2D(cogl_sampler0, clamp(uv + blur_step * 5.389603399, vec2(0.0), vec2(1.0))) * 0.068321080;
            blurred += texture2D(cogl_sampler0, clamp(uv - blur_step * 5.389603399, vec2(0.0), vec2(1.0))) * 0.068321080;
            blurred += texture2D(cogl_sampler0, clamp(uv + blur_step * 7.351547399, vec2(0.0), vec2(1.0))) * 0.024146666;
            blurred += texture2D(cogl_sampler0, clamp(uv - blur_step * 7.351547399, vec2(0.0), vec2(1.0))) * 0.024146666;
            cogl_color_out = blurred * cogl_color_in;
        `, true);
    }
});
var syncPrivacy = function syncPrivacy() {
    for (const clone of liveClones)
        clone.syncPrivacy();
};
const WINDOW_DND_SIZE = 256;
const DRAGGING_WINDOW_OPACITY = Math.round(255 * 0.82);
const DEFAULT_DRAG_THRESHOLD = 8;
const WINDOW_HOVER_SCALE = 1.028;
const WINDOW_HOVER_TIME = 75;
const DOUBLE_CLICK_TIME = 400;
const DOUBLE_CLICK_DISTANCE = 16;
// The previews rearrange as soon as one closes, so the second click of a double
// click would land on the preview that slid under the pointer.
const lastPointerClose = { time: -Infinity, x: 0, y: 0 };
function repeatsPointerClose() {
    const [x, y] = global.get_pointer();
    const doubleClick = Clutter.Settings?.get_default().double_click_time || DOUBLE_CLICK_TIME;
    return GLib.get_monotonic_time() / 1000 - lastPointerClose.time < doubleClick &&
        Math.hypot(x - lastPointerClose.x, y - lastPointerClose.y) <= Constants.px(DOUBLE_CLICK_DISTANCE);
}
var WindowPositionFlags = {
    INITIAL: 1 << 0,
    ANIMATE: 1 << 1
};
var makeOverviewDraggable = function makeOverviewDraggable(actor, params) {
    const draggable = DND.makeDraggable(actor, params);
    if (Meta.is_wayland_compositor() && !Gtk.Settings.get_default()) {
        // Native DND reads the GTK drag threshold even when no GTK display exists.
        const nativeMaybeStartDrag = draggable._maybeStartDrag;
        draggable._maybeStartDrag = function (event) {
            if (Gtk.Settings.get_default())
                return nativeMaybeStartDrag.call(this, event);
            const [x, y] = event.get_coords();
            if (Math.abs(x - this._dragStartX) > DEFAULT_DRAG_THRESHOLD ||
                Math.abs(y - this._dragStartY) > DEFAULT_DRAG_THRESHOLD) {
                this.startDrag(x, y, event);
                this._updateDragPosition(event);
            }
            return Clutter.EVENT_STOP;
        };
    }
    return draggable;
};
var WindowClone = class WindowClone {
    constructor(realWindow, myContainer) {
        this._privacyEffects = [];
        this._hiddenPreviewChildren = null;
        this._privacyScale = 1;
        this._destroyed = false;
        this._activationIdleId = 0;
        this._refreshIdleId = 0;
        this._refreshPending = false;
        this._refreshDeferredByAnimation = false;
        /** True only during the initial desktop-to-overview handoff animation. */
        this._handoffAnimating = false;
        this._hasInitialGeometry = false;
        this._slotScale = 1;
        this._hoverScaled = false;
        this._hoverRaised = false;
        this._hoverDx = 0;
        this._hoverDy = 0;
        this._wasHoverScaledOnDrag = false;
        this._acceptedTransferPending = false;
        this._overlayPreparedGeneration = -1;
        // Target geometry the visible caption was last laid out for, see positionWindows.
        this._overlayGeometryKey = '';
        this._disconnectWindowSignals = () => { };
        this._draggable = null;
        this._disconnectDialogWatch = 0;
        this._pressedButton = 0;
        try {
            this._init(realWindow, myContainer);
        }
        catch (error) {
            Lifecycle.destroy(this.actor);
            this._onDestroy();
            throw error;
        }
    }
    _init(realWindow, myContainer) {
        this.myContainer = myContainer;
        this.realWindow = realWindow;
        this.metaWindow = realWindow.meta_window;
        this.overlay = null;
        this.closedFromOverview = false;
        this._is_new_window = false; // Window opened while in the overview
        this._is_transferred_window = false; // Existing window moved by DND/workspace/monitor
        this._positionAnimating = false;
        // Original position of the full-sized window
        this.origX = 0;
        this.origY = 0;
        // The MetaShapedTexture that we clone has a size that includes
        // the invisible border; this is inconvenient; rather than trying
        // to compensate all over the place we insert a ClutterGroup into
        // the hierarchy that is sized to only the visible portion.
        // Keep every compositor clone confined to the logical window frame.
        // Window actors may expose a larger buffer (shadows) or a temporarily
        // stale allocation while a maximized/full-screen window changes
        // monitor. Without allocation clipping, that mismatch can paint
        // transparent/foreign-looking regions inside the overview thumbnail.
        this.actor = new Clutter.Actor({ reactive: true, clip_to_allocation: true });
        const nativeEase = this.actor.ease;
        this.actor.ease = function (params) {
            nativeEase.call(this, Constants.preferences.animations ? params : { ...params, duration: 0, delay: 0 });
        };
        // Preserve the window's own transparent corners and decoration shape.
        // The rectangular allocation clip only excludes compositor shadows.
        this.refreshClone(true);
        liveClones.add(this);
        this.syncAccessibleName();
        this.syncPrivacy();
        this.actor._delegate = this;
        // overview.js uses this marker to distinguish a window interaction
        // from a background swipe. Do not start both gestures for one press.
        this.actor._overviewWindowActor = true;
        this._stackAbove = null;
        let workspaceChangedId = 0;
        const windowSignals = [];
        this._disconnectWindowSignals = function () {
            this._disconnectWindowSignals = function () { };
            Lifecycle.disconnect(this.metaWindow, workspaceChangedId);
            for (const id of windowSignals)
                Lifecycle.disconnect(this.realWindow, id);
        };
        const refreshPreview = this._onRealWindowSizeChanged.bind(this);
        windowSignals.push(this.realWindow.connect('notify::size', refreshPreview));
        if (Meta.is_wayland_compositor() && this.realWindow.get_texture) {
            for (const signal of ['actor-added', 'actor-removed', 'notify::opacity'])
                windowSignals.push(this.realWindow.connect(signal, refreshPreview));
        }
        workspaceChangedId = this.metaWindow.connect('workspace-changed', (w, oldws) => this.emit('workspace-changed', oldws));
        windowSignals.push(this.realWindow.connect('destroy', this._disconnectWindowSignals.bind(this)));
        this.actor.connect('button-release-event', this._onButtonRelease.bind(this));
        this.actor.connect('button-press-event', this._onButtonPress.bind(this));
        // Reuse Cinnamon's native DND implementation, exactly as Expo does.
        // Let native DND cancel active drags before our teardown settles a
        // return animation whose completion would be lost on actor destruction.
        this._draggable = makeOverviewDraggable(this.actor, {
            restoreOnSuccess: false,
            dragActorMaxSize: Constants.px(WINDOW_DND_SIZE),
            dragActorOpacity: DRAGGING_WINDOW_OPACITY
        });
        this._draggable.connect('drag-begin', this._onDragBegin.bind(this));
        this._draggable.connect('drag-cancelled', this._onDragCancelled.bind(this));
        this._draggable.connect('drag-end', this._onDragEnd.bind(this));
        this.inDrag = false;
        this.dragCancelled = false;
        this.actor.connect('destroy', this._onDestroy.bind(this));
        this._selected = false;
    }
    // The preview is a plain Clutter actor, so it has no St accessible_name:
    // name it through its ATK object, as GNOME names its window previews.
    syncAccessibleName() {
        try {
            const accessible = this.actor.get_accessible?.();
            if (!accessible)
                return;
            const title = this.metaWindow.get_title?.() || this.metaWindow.title || '';
            accessible.set_name(title);
            const Atk = imports.gi.Atk;
            if (Atk?.Role)
                accessible.set_role(Atk.Role.PUSH_BUTTON);
        }
        catch (_error) { }
    }
    syncPrivacy() {
        if (this._destroyed)
            return;
        if (Constants.preferences.privacy && !this._privacyEffects.length) {
            for (const horizontal of [true, false]) {
                const effect = new PrivacyBlur();
                effect.setDirection(horizontal, this.actor.width * this._privacyScale, this.actor.height * this._privacyScale);
                effect.enabled = this._hiddenPreviewChildren === null;
                this.actor.add_effect(effect);
                this._privacyEffects.push(effect);
            }
        }
        else if (!Constants.preferences.privacy && this._privacyEffects.length) {
            for (const effect of this._privacyEffects)
                this.actor.remove_effect(effect);
            this._privacyEffects = [];
        }
        this.setPrivacyScale(this._privacyScale);
    }
    setSymbolicPreview(enabled) {
        if (this._destroyed || enabled === (this._hiddenPreviewChildren !== null))
            return;
        if (enabled) {
            this._hidePreviewChildren();
            symbolicPreviewColor ??= new Clutter.Color({ red: 75, green: 95, blue: 115, alpha: 255 });
        }
        else {
            for (const child of this._hiddenPreviewChildren)
                if (!child.is_finalized())
                    child.show();
            this._hiddenPreviewChildren = null;
        }
        this.actor.background_color = enabled ? symbolicPreviewColor : null;
        for (const effect of this._privacyEffects)
            effect.enabled = !enabled;
    }
    _hidePreviewChildren() {
        this._hiddenPreviewChildren = this.actor.get_children().filter(child => child.visible);
        for (const child of this._hiddenPreviewChildren)
            child.hide();
    }
    setPrivacyScale(scale) {
        this._privacyScale = scale;
        this._privacyEffects.forEach((effect, index) => effect.setDirection(index === 0, this.actor.width * scale, this.actor.height * scale));
    }
    getRestScale() {
        return this._slotScale > 0 ? this._slotScale : (Number(this.actor.scale_x) || 1);
    }
    setHoverScale(hovered, animate = true) {
        if (this._destroyed || this.actor.is_finalized()) {
            this._hoverScaled = false;
            return;
        }
        const active = Boolean(hovered && !this.inDrag && !this._positionAnimating &&
            !this._handoffAnimating && !this.myContainer?.leavingOverview &&
            Constants.preferences.animations && !Constants.preferences.lightweight);
        if (active === this._hoverScaled)
            return;
        const baseScale = this._slotScale;
        if (!(baseScale > 0) || !Number.isFinite(baseScale)) {
            this._hoverScaled = false;
            return;
        }
        if (!active) {
            this._hoverScaled = false;
            this._hoverDx = 0;
            this._hoverDy = 0;
            // Leaving Overview cleanly interpolates straight from the current
            // paint transform back to the desktop window bounds.
            if (this.myContainer?.leavingOverview)
                return;
            if (!animate || !Constants.preferences.animations) {
                Lifecycle.removeTransitions(this.actor);
                this.actor.set_scale(baseScale, baseScale);
                this.actor.translation_x = 0;
                this.actor.translation_y = 0;
                return;
            }
            Constants.ease(this.actor, {
                scale_x: baseScale,
                scale_y: baseScale,
                translation_x: 0,
                translation_y: 0,
                duration: WINDOW_HOVER_TIME,
                mode: Constants.MOTION.feedbackMode
            });
            return;
        }
        this._hoverScaled = true;
        const parent = this.actor.get_parent();
        const overlays = this.myContainer?._windowOverlaysGroup;
        if (parent && overlays && overlays.get_parent() === parent) {
            parent.set_child_below_sibling(this.actor, overlays);
            this._hoverRaised = true;
        }
        const [w, h] = this.actor.get_size();
        const targetScale = baseScale * WINDOW_HOVER_SCALE;
        const deltaScale = targetScale - baseScale;
        const dx = -Math.round((Math.max(0, Number(w) || 0) * deltaScale) / 2);
        const dy = -Math.round((Math.max(0, Number(h) || 0) * deltaScale) / 2);
        this._hoverDx = dx;
        this._hoverDy = dy;
        if (!animate || !Constants.preferences.animations) {
            this.actor.set_scale(targetScale, targetScale);
            this.actor.translation_x = dx;
            this.actor.translation_y = dy;
            return;
        }
        Constants.ease(this.actor, {
            scale_x: targetScale,
            scale_y: targetScale,
            translation_x: dx,
            translation_y: dy,
            duration: WINDOW_HOVER_TIME,
            mode: Constants.MOTION.feedbackMode
        });
    }
    refreshClone(withTransients) {
        this.actor.destroy_all_children();
        const frameRect = this.metaWindow.get_frame_rect();
        let { x, y, width, height } = frameRect;
        let bufferRect = frameRect;
        try {
            const candidate = this.metaWindow.get_buffer_rect();
            if (candidate &&
                [candidate.x, candidate.y, candidate.width, candidate.height].every(Number.isFinite) &&
                candidate.width > 0 && candidate.height > 0)
                bufferRect = candidate;
        }
        catch (e) { }
        const clones = this._createWindowClones(withTransients);
        if (clones.length === 1) {
            const texture = this._getDirectPreviewTexture(bufferRect);
            if (texture && clones[0].actor.content !== texture) {
                const preview = new Clutter.Actor({ content: texture });
                Lifecycle.destroy(clones[0].actor);
                clones[0].actor = preview;
            }
        }
        let leftGap, topGap;
        for (let i = 0; i < clones.length; i++) {
            let clone = clones[i];
            let cloneX = Number(clone.x);
            let cloneY = Number(clone.y);
            if (i === 0) {
                // Cinnamon's WindowUtils derives the clone allocation from
                // MetaWindowActor.get_size(), while positioning it from the
                // buffer rect. During maximize/full-screen/monitor transitions
                // those two values can briefly disagree. Normalise the primary
                // clone to the authoritative Meta buffer geometry so its source
                // fills the thumbnail instead of occupying only the top-left
                // portion and exposing whatever is behind the transparent area.
                cloneX = bufferRect.x;
                cloneY = bufferRect.y;
                try {
                    clone.actor.set_size(bufferRect.width, bufferRect.height);
                }
                catch (e) { }
            }
            leftGap = x - cloneX;
            topGap = y - cloneY;
            // Clip every child, including the primary window. The parent also
            // clips to allocation, but an explicit child clip excludes shadows
            // and guards against compositor actors whose buffer extends beyond
            // the logical frame on scaled or multi-monitor setups.
            try {
                clone.actor.set_clip(leftGap, topGap, width, height);
            }
            catch (e) { }
            clone.actor.set_position(-leftGap, -topGap);
            this.actor.add_actor(clone.actor);
        }
        this.actor.set_size(Math.max(1, width), Math.max(1, height));
        if (this._hiddenPreviewChildren)
            this._hidePreviewChildren();
        this.setPrivacyScale(this._privacyScale);
        // Only the constructor should place the clone at desktop coordinates.
        // A late first-map/resize notification can arrive after Overview has
        // already moved it into a slot; resetting its position here separates
        // the preview from its independently positioned focus chrome.
        if (!this._hasInitialGeometry) {
            this.actor.set_position(x, y);
            this._hasInitialGeometry = true;
        }
        this.origX = x;
        this.origY = y;
        this.realWindow.queue_redraw();
    }
    // Cinnamon's windowUtils.createWindowClone() does not guard transients:
    // a dialog that has no compositor actor yet (just mapped, or being
    // destroyed) makes it throw, which would abort this preview and with it
    // the whole Overview opening. Fall back to the main window alone, then
    // to an empty preview that the next size/map refresh fills in.
    _createWindowClones(withTransients) {
        try {
            return WindowUtils.createWindowClone(this.metaWindow, 0, 0, withTransients);
        }
        catch (error) {
            if (Constants.isDebugEnabled())
                Constants.debugLog('[CMO][WindowClone] createWindowClone failed: ' + error);
        }
        if (withTransients) {
            try {
                return WindowUtils.createWindowClone(this.metaWindow, 0, 0, false);
            }
            catch (_error) { }
        }
        return [];
    }
    _getDirectPreviewTexture(buffer) {
        if (!Meta.is_wayland_compositor() || this.realWindow.opacity !== 255 ||
            this.realWindow.get_n_children() !== 1)
            return null;
        const surface = this.realWindow.get_first_child();
        if (!surface || !surface.visible || surface.opacity !== 255 || surface.get_n_children() !== 0 ||
            surface.x !== 0 || surface.y !== 0 || surface.scale_x !== 1 || surface.scale_y !== 1)
            return null;
        const [width, height] = surface.get_size();
        if (width !== buffer.width || height !== buffer.height)
            return null;
        // A single aligned surface can paint its live texture without traversing the window actor.
        const texture = this.realWindow.get_texture?.();
        return surface.content === texture ? texture : null;
    }
    closeFromPointer() {
        if (repeatsPointerClose())
            return;
        const [x, y] = global.get_pointer();
        Object.assign(lastPointerClose, { time: GLib.get_monotonic_time() / 1000, x, y });
        this.closeWindow();
    }
    closeWindow() {
        if (this._destroyed || this.metaWindow.can_close?.() === false)
            return;
        // A confirmation dialog opens behind the Overview: leave for it. On
        // Wayland a window learns its parent after it was created, so look when
        // it appears. The window manager's 'map' is no substitute: Cinnamon 6.6
        // stops emitting it after a window closed during a workspace switch.
        if (this._disconnectDialogWatch)
            this._disconnectDialogWatch();
        const appearing = [];
        const createdId = global.display.connect('window-created', (_display, window) => {
            const actor = window.get_compositor_private();
            if (!actor)
                return;
            appearing.push([actor, actor.connect('show', () => {
                    if (window.get_transient_for() !== this.metaWindow)
                        return;
                    if (this._disconnectDialogWatch)
                        this._disconnectDialogWatch();
                    Lifecycle.removeSource(this._activationIdleId);
                    this._activationIdleId = Mainloop.idle_add(() => {
                        this._activationIdleId = 0;
                        if (!this._destroyed)
                            this.emit('activated');
                        return false;
                    });
                })]);
        });
        this._disconnectDialogWatch = () => {
            this._disconnectDialogWatch = 0;
            Lifecycle.disconnect(global.display, createdId);
            for (const [actor, id] of appearing)
                Lifecycle.disconnect(actor, id);
        };
        this.closedFromOverview = true;
        this.metaWindow.delete(global.get_current_time());
    }
    setStackAbove(actor) {
        this._stackAbove = actor;
        // Cinnamon 6.6.x implements Actor.raise() through an override that logs
        // an error when the two actors are temporarily reparented. Window clones
        // can legitimately be reparented during zoom/DND, so only reorder true
        // siblings and use the parent API directly.
        if (!this.actor || this.actor.is_finalized())
            return;
        let parent = this.actor.get_parent();
        if (!parent)
            return;
        if (this._stackAbove == null) {
            parent.set_child_below_sibling(this.actor, null);
            this._hoverRaised = false;
            return;
        }
        if (!this._stackAbove || this._stackAbove.is_finalized() ||
            this._stackAbove.get_parent() !== parent) {
            try {
                Constants.debugLog('[CMO][Stack] skipped non-sibling restack');
            }
            catch (e) { }
            return;
        }
        parent.set_child_above_sibling(this.actor, this._stackAbove);
        this._hoverRaised = false;
    }
    destroy() {
        if (!this.actor || this.actor.is_finalized()) {
            this._onDestroy();
            return;
        }
        this.actor.destroy();
    }
    _onRealWindowSizeChanged() {
        if (this._destroyed)
            return;
        this._refreshPending = true;
        // A closed Overview captures nothing: a window being resized would
        // rebuild its hidden preview in every frame. See captureHeldRefresh().
        if (this.myContainer._myWorkspace?.myView?.dormant)
            return;
        // H5: During the initial desktop-to-overview handoff animation, a native
        // size notification would trigger destroy_all_children() + full clone
        // rebuild in the middle of a compositor frame — a spike that causes
        // a visible frame drop during the 280ms entrance animation.
        // Use _handoffAnimating (set only during initialPositioning) to distinguish
        // this case from new-window animations, which must NOT be deferred because
        // the resize needs to supersede the in-flight birth tween immediately.
        if (this._handoffAnimating) {
            this._refreshDeferredByAnimation = true;
            return;
        }
        if (this.inDrag || this._refreshIdleId)
            return;
        // Several native size notifications often describe one resize. The
        // expensive clone refresh must be coalesced, not just the later layout.
        // GLib.PRIORITY_LOW lets ready redraw sources run before clone
        // reconstruction; it does not preempt a callback already running.
        this._refreshIdleId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._refreshIdleId = 0;
            this._flushCloneRefresh();
            return false;
        });
    }
    // The capture a size change asked for while the pre-built scene was dormant.
    // The window has the frame it was built with (the scene signature), so the
    // previews need no new layout.
    captureHeldRefresh() {
        if (this._destroyed || !this._refreshPending)
            return;
        this._refreshPending = false;
        this.refreshClone(true);
    }
    _flushCloneRefresh() {
        if (this._destroyed || this.inDrag || !this._refreshPending)
            return;
        // Closing a dragged window ends its drag after the window is gone.
        if (this.realWindow.is_finalized())
            return;
        // An idle queued just before the handoff must obey the same deferral
        // as a notification received during it.
        if (this._handoffAnimating) {
            this._refreshDeferredByAnimation = true;
            return;
        }
        if (this._refreshIdleId)
            Mainloop.source_remove(this._refreshIdleId);
        this._refreshIdleId = 0;
        this._refreshDeferredByAnimation = false;
        this._refreshPending = false;
        this.refreshClone(true);
        this.emit('size-changed');
    }
    _onDragBegin(draggable, time) {
        this._pressedButton = 0;
        this._wasHoverScaledOnDrag = this._hoverScaled;
        this._hoverScaled = false;
        this._hoverDx = 0;
        this._hoverDy = 0;
        this.inDrag = true;
        this._positionAnimating = false;
        this._handoffAnimating = false;
        // Native DND reparents this same actor and takes over its geometry.
        // Stop overview tweens before DND installs its own scale animation.
        this.actor.remove_all_transitions();
        // Bake an interrupted paint-only Overview translation into the drag
        // actor before native DND reparents and scales it. Otherwise the DND
        // origin can inherit an offset from a half-finished window tween.
        const translationX = Number(this.actor.translation_x) || 0;
        const translationY = Number(this.actor.translation_y) || 0;
        if (translationX || translationY)
            this.actor.set_position(this.actor.x + translationX, this.actor.y + translationY);
        this.actor.translation_x = 0;
        this.actor.translation_y = 0;
        this.overlay?.hide();
        this.dragCancelled = false;
        this._selected = true;
        WindowMenu.closeContextMenu(this);
        if (Constants.isDebugEnabled()) {
            let dragWorkspace = null;
            try {
                dragWorkspace = this.metaWindow.get_workspace();
            }
            catch (e) { }
            let dragWorkspaceIndex = 'none';
            try {
                if (dragWorkspace)
                    dragWorkspaceIndex = dragWorkspace.index();
            }
            catch (e) { }
            Constants.debugLog('[CMO][DND] begin window=' + this.metaWindow.get_stable_sequence() +
                ' workspace=' + String(dragWorkspaceIndex));
        }
        this.emit('drag-begin', time);
    }
    _onDragCancelled(draggable, time) {
        this.dragCancelled = true;
        this.emit('drag-cancelled', time);
    }
    _onDragEnd(draggable, time, success) {
        const restoreHoverGeometry = !success && !this._acceptedTransferPending && this._wasHoverScaledOnDrag;
        this._wasHoverScaledOnDrag = false;
        this.inDrag = false;
        this._flushCloneRefresh();
        this.actor.translation_x = 0;
        this.actor.translation_y = 0;
        if (!success)
            this._acceptedTransferPending = false;
        // Native cancellation can restore geometry without resetting opacity.
        // Touch the clone only after drag-end; snap-back still owns it before.
        if (!this._destroyed && !this.actor.is_finalized())
            this.actor.opacity = success && this._acceptedTransferPending ? 0 : 255;
        if (restoreHoverGeometry && !this._destroyed &&
            this.myContainer && !this.myContainer._destroyed && !this.myContainer.leavingOverview)
            this.myContainer.positionWindows(WindowPositionFlags.ANIMATE);
        if (Constants.isDebugEnabled())
            Constants.debugLog('[CMO][DND] end success=' + success + ' cancelled=' + this.dragCancelled);
        this.emit('drag-end', time, success);
    }
    _onDestroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        const draggable = this._draggable;
        if (draggable?._eventsGrabbed && !draggable._dragInProgress &&
            draggable._dragActor === this.actor) {
            // Keep the native grab until button release so it cannot click
            // through; its return callback cannot finish a destroyed actor.
            draggable._animationInProgress = false;
            draggable._dragOrigParent = null;
            global.unset_cursor();
            if (!draggable._buttonDown)
                draggable._dragComplete();
        }
        if (this._refreshIdleId)
            Mainloop.source_remove(this._refreshIdleId);
        this._refreshIdleId = 0;
        this._refreshPending = false;
        if (this._activationIdleId) {
            Mainloop.source_remove(this._activationIdleId);
            this._activationIdleId = 0;
        }
        // DND may lose its listeners when the source actor is destroyed by a
        // workspace change. Ensure WorkspacesView always releases its monitor.
        if (this.inDrag) {
            this.inDrag = false;
            this.emit('drag-end', global.get_current_time(), false);
        }
        this._disconnectWindowSignals();
        if (this._disconnectDialogWatch)
            this._disconnectDialogWatch();
        liveClones.delete(this);
        this._hiddenPreviewChildren = null;
        this._privacyEffects = [];
        if (this.actor) {
            this.actor._delegate = null;
            this.actor._overviewWindowActor = false;
        }
        this._draggable = null;
        this.disconnectAll();
    }
    _onButtonPress(actor, event) {
        // a button-press on a clone already showing a menu should
        // not open a new-menu, only close the current menu.
        this.menuCancelled = WindowMenu.closeContextMenu(this);
        this._pressedButton = repeatsPointerClose() ? 0 : event.get_button();
        // Native DND rejects presses during a scale transition. Freeze the
        // hover effect in place before DND processes this same button press.
        if (event.get_button() === 1 && !this.inDrag && !this._positionAnimating && !this._handoffAnimating) {
            for (const property of ['scale-x', 'scale-y', 'translation-x', 'translation-y'])
                actor.remove_transition(property);
        }
    }
    _onButtonRelease(actor, event) {
        // The pressed window can close and bring this preview under the pointer.
        const button = event.get_button(), pressed = this._pressedButton === button;
        this._pressedButton = 0;
        if (!pressed)
            return true;
        switch (button) {
            case 1:
                this._selected = true;
                this.emit('activated', global.get_current_time());
                return true;
            case 2:
                this.closeFromPointer();
                return true;
            case 3:
                if (!this.menuCancelled) {
                    this.emit('context-menu-requested');
                }
                this.menuCancelled = false;
                return true;
        }
        return false;
    }
};
Signals.addSignalMethods(WindowClone.prototype);
