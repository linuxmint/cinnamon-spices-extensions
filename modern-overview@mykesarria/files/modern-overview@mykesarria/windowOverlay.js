"use strict";
// windowOverlay.js - The chrome of a window preview: app icon, caption, close button and border.
const Clutter = imports.gi.Clutter;
const Mainloop = imports.mainloop;
const Meta = imports.gi.Meta;
const Pango = imports.gi.Pango;
const Cinnamon = imports.gi.Cinnamon;
const St = imports.gi.St;
const Signals = imports.signals;
// Cinnamon 6.8 clears this extension's own importer on reload but never
// imports.extensions[UUID]; Cinnamon 6.6 has no getCurrentExtension and
// deletes imports.extensions[UUID] instead. See docs/CINNAMON-68-GESTURES.md.
const Extension = ((current = imports.ui.extension?.getCurrentExtension?.()) => current?.uuid.endsWith('modern-overview@mykesarria') && current.imports
    ? current.imports : imports.extensions['modern-overview@mykesarria'])();
const Lifecycle = Extension.lifecycle;
const Constants = Extension.constants;
const Theme = Extension.theme;
const _ = Extension.constants.translate;
// Close button and hover chrome timings are kept deliberately short so
// window thumbnail interactions feel as crisp as the native Expo applet.
const WINDOW_CLOSE_FADE_IN_TIME = 28;
const WINDOW_HOVER_FADE_OUT_TIME = 35;
// For themes and tests; the visible cue is the caption's accent surface.
const DEMANDS_ATTENTION_CLASS_NAME = "cmo-window-demands-attention";
const WINDOWOVERLAY_ICON_SIZE = 32;
const COMPACT_ICON_OVERLAP = 0.6;
const WINDOW_IDENTITY_FOCUS_SCALE = 34 / WINDOWOVERLAY_ICON_SIZE;
// Icon focus scale easing is shortened so keyboard navigation between
// window previews has the same snappy feel as App grid navigation.
const WINDOW_IDENTITY_FOCUS_TIME = 40;
const WINDOW_IDENTITY_PREVIEW_GAP = 7;
const WINDOW_IDENTITY_CHILD_GAP = 4;
const WINDOW_IDENTITY_ROW_CLEARANCE = 5;
// The pressed close button changes style and waits for the next layout, and until
// then Clutter does not find it under the pointer. A touchpad tap sends press
// and release together: the release arrives in that gap, reported over what is
// below the button, and St takes it for a release outside.
function keepQuickClicks(button) {
    let pressed = false;
    button.connect('button-press-event', (_actor, event) => {
        pressed = event.get_button() === 1;
        return false;
    });
    button.connect('button-release-event', (_actor, event) => {
        const source = event.get_source();
        const missed = pressed && event.get_button() === 1 && !button.has_allocation() &&
            !(source && button.contains(source));
        pressed = false;
        if (missed) {
            const [x, y] = event.get_coords(), [left, top] = button.get_transformed_position(), [width, height] = button.get_transformed_size();
            if (x >= left && y >= top && x < left + width && y < top + height)
                button.emit('clicked', 1);
        }
        return false;
    });
}
/**
 * @windowClone: Corresponding window clone
 * @parentActor: The actor which will be the parent of all overlay items
 *               such as app icon and window caption
 */
var WindowOverlay = class WindowOverlay {
    constructor(windowClone, parentActor, initiallyHidden = false) {
        this._destroyed = false;
        this._pointerHovered = false;
        this._demandsAttention = false;
        this._compact = false;
        this._updateCaptionId = 0;
        this._styleRefreshId = 0;
        this._styleGeometrySignature = '';
        this._ensuringCaptionStyle = false;
        this._styleChangedWhileEnsuring = false;
        this._cachedCloseSize = null;
        this._cachedCloseScale = -1;
        this._captionHeightCache = null;
        this._captionSizeRevision = 0;
        this._captionVisibilityChanges = 0;
        this._buttonSide = null;
        this._cloneDestroyId = 0;
        try {
            this._init(windowClone, parentActor, initiallyHidden);
        }
        catch (error) {
            this._onDestroy();
            throw error;
        }
    }
    _init(windowClone, parentActor, initiallyHidden) {
        let metaWindow = windowClone.metaWindow;
        this._windowClone = windowClone;
        this._cloneDestroyId = windowClone.actor.connect('destroy', this._onDestroy.bind(this));
        this._parentActor = parentActor;
        this._hidden = initiallyHidden;
        this._isSelected = initiallyHidden ? false : null;
        let tracker = Cinnamon.WindowTracker.get_default();
        let app = tracker.get_window_app(metaWindow);
        let icon = null;
        if (app) {
            icon = app.create_icon_texture_for_window(WINDOWOVERLAY_ICON_SIZE, metaWindow);
        }
        if (!icon) {
            icon = new St.Icon({ icon_name: 'application-x-executable',
                icon_type: St.IconType.FULLCOLOR,
                icon_size: WINDOWOVERLAY_ICON_SIZE });
        }
        this.appIcon = icon;
        // Selection outline only. It never masks or repaints window pixels;
        // each preview keeps the source window's native corners.
        this.border = new St.Widget({ style_class: 'cmo-window-border', important: true, visible: false });
        this.border._overviewWindowActor = true;
        this.border.set_pivot_point(0.5, 0.5);
        this.borderWidth = 0;
        // Identity block: keep application recognition visually stable even
        // when many previews become too small to identify by contents alone.
        // The icon has a fixed logical size and the one-line title sits below
        // it, centered under the preview. This mirrors the strongest part of
        // GNOME's overview recognition model without turning each preview into
        // a heavy card.
        let caption = new St.BoxLayout({
            style_class: 'cmo-window-caption',
            vertical: true,
            visible: !initiallyHidden,
            x_align: Clutter.ActorAlign.CENTER
        });
        this.caption = caption;
        caption._overviewWindowActor = true;
        this._captionSpacing = Constants.px(WINDOW_IDENTITY_PREVIEW_GAP);
        this._captionChildSpacing = Constants.px(WINDOW_IDENTITY_CHILD_GAP);
        this._captionRowClearance = Constants.px(WINDOW_IDENTITY_ROW_CLEARANCE);
        icon.set_x_align(Clutter.ActorAlign.CENTER);
        icon.set_pivot_point(0.5, 0.5);
        let title = new St.Label({
            // Separate St paint caches for captions with different widths.
            name: 'cmo-window-title-' + metaWindow.get_stable_sequence(),
            text: metaWindow.title,
            style_class: 'cmo-window-title',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER
        });
        this.titleLabel = title;
        title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        title.clutter_text.set_line_wrap(false);
        title.clutter_text.set_single_line_mode(true);
        this._updateCaptionId = metaWindow.connect('notify::title', w => {
            this._invalidateCaptionHeight();
            title.set_text(w.title);
            this._windowClone.syncAccessibleName();
            this._windowClone._overlayPreparedGeneration = -1;
            this._windowClone.myContainer._showWindowOverlay(this._windowClone, false);
        });
        // Close button
        let button = new St.Button({ style_class: 'cmo-window-close',
            accessible_name: _('Close window'),
            visible: false, reactive: false,
            child: new St.Icon({ icon_name: 'window-close-symbolic', icon_size: 16 }) });
        this.closeButton = button;
        Theme.bind(this.border, 'windowBorder');
        Theme.bind(caption, 'caption');
        // Keep the application icon visually free, while restoring the
        // compact theme-derived surface around the title only. This preserves
        // the stronger icon recognition from alpha41 without turning the
        // entire identity block back into a heavy card.
        Theme.bind(title, 'captionTitle');
        Theme.bind(button, 'close');
        this.syncAttention();
        caption.add_actor(icon);
        // The title and its shadow share one place in the caption.
        const titleSlot = new St.Widget({ layout_manager: new Clutter.BinLayout(), x_align: Clutter.ActorAlign.CENTER });
        titleSlot.add_actor(title);
        Theme.addShadow(title, 'title', titleSlot);
        caption.add_actor(titleSlot);
        button._overviewWindowActor = true;
        keepQuickClicks(button);
        button.connect('clicked', () => this._windowClone.closeFromPointer());
        button._overlap = Constants.px(16);
        parentActor.add_actor(this.border);
        parentActor.add_actor(caption);
        parentActor.add_actor(button);
        Theme.addShadow(button, 'close', parentActor);
        let styleChangedCallback = this._onStyleChanged.bind(this);
        this.border.connect('style-changed', styleChangedCallback);
        caption.connect('style-changed', styleChangedCallback);
        button.connect('style-changed', styleChangedCallback);
        const captionSizeChanged = this._invalidateCaptionHeight.bind(this);
        const childRelayout = () => {
            if (!this._captionVisibilityChanges)
                captionSizeChanged();
        };
        icon.connect('queue-relayout', childRelayout);
        title.connect('queue-relayout', childRelayout);
        title.connect('style-changed', captionSizeChanged);
        // Selection follows pointer entry immediately.  Waiting for
        // PointerTracker.hasMoved() made a newly-entered preview feel sticky
        // and sometimes required a second mouse movement before highlighting.
        windowClone.actor.connect('enter-event', this._onPointerEnter.bind(this));
        windowClone.actor.connect('motion-event', this._onPointerMotion.bind(this));
        windowClone.actor.connect('leave-event', this._onPointerLeave.bind(this));
        button.connect('enter-event', this._onPointerEnter.bind(this));
        button.connect('leave-event', this._onPointerLeave.bind(this));
        this._idleToggleCloseId = 0;
        // force a style change if we are already on a stage - otherwise
        // the signal will be emitted normally when we are added
        if (parentActor.get_stage())
            this._onStyleChanged();
    }
    // A window asking for attention shows its title on the accent color.
    setAttention(demanded) {
        if (this._destroyed || demanded === this._demandsAttention)
            return;
        this._demandsAttention = demanded;
        if (demanded)
            this.caption.add_style_class_name(DEMANDS_ATTENTION_CLASS_NAME);
        else
            this.caption.remove_style_class_name(DEMANDS_ATTENTION_CLASS_NAME);
        Theme.bind(this.titleLabel, 'captionTitle', demanded);
    }
    syncAttention() {
        const { demands_attention, urgent } = this._windowClone.metaWindow;
        this.setAttention(!!(demands_attention || urgent));
    }
    setSelected(selected, deferPointerLeave = false) {
        if (this._destroyed)
            return;
        // Re-entering the clone or its close button must cancel a pending
        // leave grace period even if the logical selection never changed.
        if (selected && this._idleToggleCloseId > 0) {
            Mainloop.source_remove(this._idleToggleCloseId);
            this._idleToggleCloseId = 0;
        }
        // Selection is logical state; chrome is visual state. During native
        // window motion the clone can cross the pointer before reaching its
        // final slot. Remember that it is selected, but defer caption focus
        // and the close button until updatePositions() has settled.
        const ownerView = this._windowClone.myContainer?._myWorkspace?.myView;
        const dragInProgress = !!ownerView?.isDragInProgress();
        const motionBlocked = this._hidden || this._windowClone.inDrag ||
            this._windowClone._positionAnimating || dragInProgress;
        if (motionBlocked) {
            this._isSelected = selected;
            this._pointerHovered = false;
            if (this._windowClone._hoverScaled)
                this._windowClone.setHoverScale(false, false);
            Lifecycle.removeTransitions(this.border);
            Lifecycle.removeTransitions(this.closeButton);
            this.border.set_scale(1, 1);
            this.border.opacity = 0;
            this.border.hide();
            this.closeButton.opacity = 0;
            this.closeButton.reactive = false;
            this.closeButton.hide();
            this.caption.remove_style_pseudo_class('focus');
            Lifecycle.removeTransitions(this.appIcon);
            this.appIcon.scale_x = 1;
            this.appIcon.scale_y = 1;
            return;
        }
        if (this._isSelected === selected)
            return;
        this._isSelected = selected;
        if (selected) {
            this._showCloseButton();
        }
        else {
            if (deferPointerLeave) {
                // A clone and its close button are sibling actors. Defer the
                // leave decision only to the next idle so Cinnamon can deliver
                // the matching enter event to the button (or another window)
                // first. A fixed 90 ms grace made pointer traversal feel laggy,
                // especially on high-refresh displays.
                this._isSelected = true;
                this._deferHideCloseButton();
            }
            else {
                this._hideCloseButton();
            }
        }
    }
    _setCaptionVisible(visible) {
        // Our own hide/show queues child relayout with the same size inputs.
        this._captionVisibilityChanges++;
        try {
            if (visible)
                this.caption.show();
            else
                this.caption.hide();
        }
        finally {
            this._captionVisibilityChanges--;
        }
    }
    hide() {
        if (this._destroyed || (this._hidden && this._isSelected === false &&
            !this._pointerHovered && !this._windowClone._hoverScaled))
            return;
        this._hidden = true;
        this._isSelected = false;
        this._pointerHovered = false;
        if (this._windowClone._hoverScaled)
            this._windowClone.setHoverScale(false, false);
        this._setCaptionVisible(false);
        Lifecycle.removeTransitions(this.border);
        this.border.set_scale(1, 1);
        this.border.hide();
        this.closeButton.hide();
        this.closeButton.reactive = false;
        Lifecycle.removeTransitions(this.appIcon);
        this.appIcon.scale_x = 1;
        this.appIcon.scale_y = 1;
    }
    show() {
        // Style refreshes may show already-visible chrome again. Selection
        // changes are handled by setSelected; do not restart its native tweens.
        if (this._destroyed || !this._hidden)
            return;
        this._hidden = false;
        this._setCaptionVisible(true);
        if (this._isSelected)
            this._showCloseButton();
    }
    fadeIn() {
        if (this._destroyed)
            return;
        if (!this._hidden)
            return;
        this.show();
        this.caption.opacity = 0;
        Constants.ease(this.caption, {
            opacity: 255,
            duration: WINDOW_CLOSE_FADE_IN_TIME,
            mode: Constants.MOTION.feedbackMode
        });
    }
    _deferHideCloseButton() {
        if (this._destroyed)
            return;
        if (this._idleToggleCloseId === 0)
            this._idleToggleCloseId = Mainloop.idle_add(this._idleToggleCloseButton.bind(this));
    }
    _idleToggleCloseButton() {
        if (this._destroyed)
            return false;
        this._idleToggleCloseId = 0;
        if (this._windowClone.actor.has_pointer || this.closeButton.has_pointer) {
            this._pointerHovered = true;
            this._syncHoverExpand(true);
        }
        else {
            this._pointerHovered = false;
            this._isSelected = false;
            this._hideCloseButton();
        }
        return false;
    }
    _syncHoverExpand(hovered) {
        if (this._destroyed || this._hidden)
            return;
        const canExpand = Boolean(hovered && !this._windowClone.inDrag &&
            !this._windowClone._positionAnimating &&
            Constants.preferences.animations &&
            !Constants.preferences.lightweight &&
            (this._pointerHovered || this._windowClone.actor.has_pointer || this.closeButton.has_pointer));
        this._windowClone.setHoverScale(canExpand, true);
        Lifecycle.removeTransitions(this.border);
        this.border.set_scale(1, 1);
        if (canExpand) {
            this.border.opacity = 0;
            this.border.hide();
        }
        else if (hovered) {
            this.border.opacity = 255;
            this.border.show();
        }
    }
    _hideCloseButton() {
        if (this._destroyed)
            return;
        if (this._idleToggleCloseId > 0) {
            Mainloop.source_remove(this._idleToggleCloseId);
            this._idleToggleCloseId = 0;
        }
        // The focus outline must leave in the same selection change that
        // highlights the next window, without an old trailing border.
        this._pointerHovered = false;
        this._windowClone.setHoverScale(false, true);
        Lifecycle.removeTransitions(this.border);
        this.border.set_scale(1, 1);
        this.border.opacity = 0;
        this.border.hide();
        Lifecycle.removeTransitions(this.closeButton);
        this.closeButton.reactive = false;
        const startOpacity = Math.max(0, Math.min(255, Number(this.closeButton.opacity) || 0));
        Constants.ease(this.closeButton, {
            opacity: 0,
            duration: Math.max(18, Math.round(WINDOW_HOVER_FADE_OUT_TIME * startOpacity / 255)),
            mode: Constants.MOTION.feedbackMode,
            onComplete: () => { if (!this._destroyed && !this._isSelected)
                this.closeButton.hide(); }
        });
        Lifecycle.removeTransitions(this.appIcon);
        Constants.ease(this.appIcon, {
            scale_x: 1,
            scale_y: 1,
            duration: WINDOW_IDENTITY_FOCUS_TIME,
            mode: Constants.MOTION.feedbackMode
        });
        this.caption.remove_style_pseudo_class('focus');
    }
    _showCloseButton() {
        if (this._destroyed)
            return;
        this._parentActor.raise_top();
        // Show the light selection outline for keyboard focus and lightweight
        // mode; pointer hover with animations uses subtle zoom without border.
        this._syncHoverExpand(true);
        // The close affordance may still ease in very briefly; it is not part
        // of the hit-test feedback and the short transition avoids a hard pop.
        Lifecycle.removeTransitions(this.closeButton);
        this.closeButton.reactive = this._windowClone.metaWindow.can_close?.() !== false;
        if (this.closeButton.reactive) {
            this.closeButton.show();
            const startOpacity = Math.max(0, Math.min(255, Number(this.closeButton.opacity) || 0));
            Constants.ease(this.closeButton, {
                opacity: 255,
                duration: Math.max(18, Math.round(WINDOW_CLOSE_FADE_IN_TIME * (255 - startOpacity) / 255)),
                mode: Constants.MOTION.feedbackMode
            });
        }
        else {
            this.closeButton.hide();
        }
        Lifecycle.removeTransitions(this.appIcon);
        Constants.ease(this.appIcon, {
            scale_x: WINDOW_IDENTITY_FOCUS_SCALE,
            scale_y: WINDOW_IDENTITY_FOCUS_SCALE,
            duration: WINDOW_IDENTITY_FOCUS_TIME,
            mode: Constants.MOTION.feedbackMode
        });
        this.caption.add_style_pseudo_class('focus');
    }
    chromeWidths() {
        if (this._destroyed)
            return [0, 0];
        /* Reserve space for the close button on both sides, because we don't
           know on which side it is. Also to horizontally center the window. */
        let close_buttn = Math.max(this.borderWidth, this._closeButtonSize()[0] - (this.closeButton._overlap ?? 0));
        return [close_buttn, close_buttn];
    }
    _closeButtonSize() {
        // A hidden St.Button can have no allocation while the first window
        // slots are measured. Preferred size plus a logical CSS fallback keeps
        // both the visual corner and the actual hit actor in the same place.
        const scale = Math.max(1, Number(global.ui_scale) || 1);
        if (this._cachedCloseSize && this._cachedCloseScale === scale)
            return this._cachedCloseSize;
        const fallback = 32 * scale;
        let width = fallback;
        let height = fallback;
        try {
            const [, preferred] = this.closeButton.get_preferred_width(-1);
            if (Number.isFinite(preferred))
                width = Math.max(width, preferred);
        }
        catch (_e) { }
        try {
            const [, preferred] = this.closeButton.get_preferred_height(width);
            if (Number.isFinite(preferred))
                height = Math.max(height, preferred);
        }
        catch (_e) { }
        this._cachedCloseSize = [Math.round(width), Math.round(height)];
        this._cachedCloseScale = scale;
        return this._cachedCloseSize;
    }
    _invalidateCaptionHeight() {
        this._captionHeightCache = null;
        this._captionSizeRevision++;
    }
    _captionPreferredHeight() {
        if (this._destroyed)
            return 0;
        const allocatedHeight = Math.max(0, Number(this.caption.height) || 0);
        const captionWidth = this.caption.width;
        const width = captionWidth > 0 ? captionWidth : -1;
        const titleWidth = this.titleLabel.width;
        const scale = global.ui_scale;
        const onStage = this.caption.get_stage() !== null;
        let metrics = this._captionHeightCache;
        if (!onStage || !metrics || metrics.width !== width ||
            metrics.titleWidth !== titleWidth || metrics.scale !== scale) {
            // St defers style resolution for unmapped widgets, and the opening
            // lays out captions before they are mapped: the title would measure
            // with the default font (taller) and the icon as 0. Previews then
            // opened ~5% smaller and grew on the first relayout after a drop.
            // ensure_style() emits style-changed before St marks the style
            // clean, and our handler measures again: without this guard each
            // caption recursed ~130 levels deep (190 ms per opening on weak HW).
            if (onStage && !this.caption.mapped && !this._ensuringCaptionStyle) {
                this._ensuringCaptionStyle = true;
                try {
                    for (const actor of [this.caption, this.appIcon, this.titleLabel])
                        actor.ensure_style?.();
                }
                finally {
                    this._ensuringCaptionStyle = false;
                }
                // Handle the style change once, now that every part is styled;
                // measuring mid-resolution cached a half-styled caption height.
                if (this._styleChangedWhileEnsuring) {
                    this._styleChangedWhileEnsuring = false;
                    this._onStyleChanged();
                }
            }
            const revision = this._captionSizeRevision;
            let valid = true;
            const preferredHeight = (actor, forWidth, fallback) => {
                try {
                    const [, preferred] = actor.get_preferred_height(forWidth);
                    if (Number.isFinite(preferred))
                        return Math.max(fallback, preferred);
                }
                catch (e) { }
                valid = false;
                return fallback;
            };
            // Offstage and failed requests may return temporary fallback sizes.
            metrics = { width, titleWidth, scale,
                natural: preferredHeight(this.caption, width, 0),
                children: preferredHeight(this.appIcon, -1, Constants.px(WINDOWOVERLAY_ICON_SIZE)) +
                    preferredHeight(this.titleLabel, width, Constants.px(18)) };
            if (onStage && valid && revision === this._captionSizeRevision)
                this._captionHeightCache = metrics;
        }
        return Math.max(allocatedHeight, metrics.natural, metrics.children + this._captionChildSpacing);
    }
    // From the preview's lower edge to the icon; negative when it overlaps.
    _captionGap(compact) {
        return compact ? -Math.round(Constants.px(WINDOWOVERLAY_ICON_SIZE) * COMPACT_ICON_OVERLAP) : this._captionSpacing;
    }
    setCompact(compact) {
        if (this._destroyed || compact === this._compact)
            return;
        this._compact = compact;
        this._windowClone._overlayPreparedGeneration = -1;
    }
    // Height the compact caption gives back to the preview.
    compactGain() {
        return this._captionGap(false) - this._captionGap(true);
    }
    chromeHeights(compact = this._compact) {
        if (this._destroyed)
            return [0, 0];
        return [Math.max(this._closeButtonSize()[1] - (this.closeButton._overlap ?? 0), this.borderWidth),
            this._captionPreferredHeight() + this._captionGap(compact) + this._captionRowClearance];
    }
    /**
     * @cloneX: x position of windowClone
     * @cloneY: y position of windowClone
     * @cloneWidth: width of windowClone
     * @cloneHeight height of windowClone
     */
    // These parameters are not the values retrieved with
    // get_transformed_position() and get_transformed_size(),
    // as windowClone might be moving.
    // See Workspace._showWindowOverlay
    updatePositions(cloneX, cloneY, cloneWidth, cloneHeight, maxWidth, buttonSide) {
        if (this._destroyed)
            return;
        let border = this.border;
        let caption = this.caption;
        let button = this.closeButton;
        let side = buttonSide;
        if (side === undefined) {
            let layout = Meta.prefs_get_button_layout();
            side = layout?.left_buttons?.includes(Meta.ButtonFunction.CLOSE) ? St.Side.LEFT : St.Side.RIGHT;
        }
        const [buttonWidth, buttonHeight] = this._closeButtonSize();
        button.set_size(buttonWidth, buttonHeight);
        let buttonX;
        let buttonY = cloneY - (buttonHeight - (button._overlap ?? 0));
        if (side === St.Side.LEFT) {
            buttonX = cloneX - (buttonWidth - (button._overlap ?? 0));
        }
        else {
            buttonX = cloneX + (cloneWidth - (button._overlap ?? 0));
        }
        if (this._buttonSide !== side) {
            if (side === St.Side.LEFT) {
                button.remove_style_class_name('right');
                button.add_style_class_name('left');
            }
            else {
                button.remove_style_class_name('left');
                button.add_style_class_name('right');
            }
            this._buttonSide = side;
        }
        button.set_position(Math.round(buttonX), Math.round(buttonY));
        let borderX = cloneX - this.borderWidth;
        let borderY = cloneY - this.borderWidth;
        let borderWidth = cloneWidth + 2 * this.borderWidth;
        let borderHeight = cloneHeight + 2 * this.borderWidth;
        border.set_position(Math.round(borderX), Math.round(borderY));
        border.set_size(Math.round(borderWidth), Math.round(borderHeight));
        let iconWidth = Constants.px(WINDOWOVERLAY_ICON_SIZE);
        let titleWidth = Constants.px(WINDOWOVERLAY_ICON_SIZE);
        try {
            let [, preferred] = this.appIcon.get_preferred_width(-1);
            if (Number.isFinite(preferred))
                iconWidth = Math.max(1, preferred);
        }
        catch (e) { }
        try {
            let [, preferred] = this.titleLabel.get_preferred_width(-1);
            if (Number.isFinite(preferred))
                titleWidth = Math.max(1, preferred);
        }
        catch (e) { }
        // Bound the complete identity to the owning window slot. The title
        // itself receives that bound so Pango ellipsis happens inside its own
        // theme surface rather than spilling over a preview in the next row.
        let captionWidth = Math.max(1, Math.min(maxWidth, Math.max(iconWidth, titleWidth)));
        let boundedTitleWidth = Math.max(1, Math.min(captionWidth, titleWidth));
        let captionX = cloneX + (cloneWidth - captionWidth) / 2;
        let captionY = cloneY + cloneHeight + this._captionGap(this._compact);
        this.titleLabel.width = boundedTitleWidth;
        caption.set_position(Math.round(captionX), Math.round(captionY));
        caption.width = captionWidth;
    }
    _onDestroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        if (this._idleToggleCloseId > 0) {
            Mainloop.source_remove(this._idleToggleCloseId);
            this._idleToggleCloseId = 0;
        }
        if (this._styleRefreshId > 0) {
            Mainloop.source_remove(this._styleRefreshId);
            this._styleRefreshId = 0;
        }
        Lifecycle.disconnect(this._windowClone?.metaWindow, this._updateCaptionId);
        Lifecycle.disconnect(this._windowClone?.actor, this._cloneDestroyId);
        for (const actor of [this.appIcon, this.titleLabel, this.border,
            this.caption, this.closeButton])
            Lifecycle.destroy(actor);
    }
    _selectFromPointer() {
        if (this._destroyed || this._hidden)
            return;
        if (this._idleToggleCloseId > 0) {
            Mainloop.source_remove(this._idleToggleCloseId);
            this._idleToggleCloseId = 0;
        }
        this.emit('selected', global.get_current_time());
    }
    _onPointerEnter() {
        if (this._windowClone.myContainer?._myWorkspace)
            this._windowClone.myContainer._myWorkspace._keyboardNavigation = false;
        this._pointerHovered = true;
        this._selectFromPointer();
        this._syncHoverExpand(this._isSelected === true);
        return false;
    }
    _onPointerMotion() {
        if (this._destroyed || this._hidden)
            return false;
        // Every motion event of the pointer lands here; the first one did it all.
        if (this._pointerHovered && this._isSelected && !this._idleToggleCloseId &&
            (this._windowClone._hoverScaled || this.border.visible) &&
            !this._windowClone.myContainer?._myWorkspace?._keyboardNavigation)
            return false;
        if (this._windowClone.myContainer?._myWorkspace)
            this._windowClone.myContainer._myWorkspace._keyboardNavigation = false;
        this._pointerHovered = true;
        if (!this._isSelected) {
            // If keyboard navigation moved selection away while the pointer stayed
            // over this preview, the next real motion restores pointer ownership.
            this._selectFromPointer();
        }
        this._syncHoverExpand(this._isSelected === true);
        return false;
    }
    _onPointerLeave() {
        if (this._destroyed || this._hidden)
            return false;
        this._pointerHovered = false;
        this.setSelected(false, true);
        return false;
    }
    _syncStyleMetrics() {
        if (this._destroyed)
            return false;
        let titleNode = this.caption.get_theme_node();
        let previewGap = titleNode.get_length('-cinnamon-caption-spacing');
        let childGap = titleNode.get_length('spacing');
        let rowClearance = titleNode.get_length('-cinnamon-caption-row-clearance');
        this._captionSpacing = previewGap > 0 ? previewGap : Constants.px(WINDOW_IDENTITY_PREVIEW_GAP);
        this._captionChildSpacing = childGap > 0 ? childGap : Constants.px(WINDOW_IDENTITY_CHILD_GAP);
        this._captionRowClearance = rowClearance > 0 ? rowClearance : Constants.px(WINDOW_IDENTITY_ROW_CLEARANCE);
        let closeNode = this.closeButton.get_theme_node();
        const overlap = closeNode.get_length('-cinnamon-close-overlap');
        this.closeButton._overlap = overlap > 0 ? overlap :
            Constants.px(16);
        let borderNode = this.border.get_theme_node();
        this.borderWidth = borderNode.get_border_width(St.Side.TOP);
        this._cachedCloseSize = null;
        const [width, height] = this._closeButtonSize();
        const signature = [width, height, this.closeButton._overlap, this.borderWidth,
            this._captionSpacing, this._captionChildSpacing, this._captionRowClearance,
            this.titleLabel.get_theme_node().get_font().to_string(),
            this._captionPreferredHeight()].join(':');
        if (signature === this._styleGeometrySignature)
            return false;
        this._styleGeometrySignature = signature;
        return true;
    }
    _onStyleChanged() {
        if (this._ensuringCaptionStyle) {
            this._styleChangedWhileEnsuring = true;
            return;
        }
        this._invalidateCaptionHeight();
        if (!this._syncStyleMetrics())
            return;
        this._parentActor.queue_relayout();
        // During the opening handoff (positionAnimating), overlay positions are
        // already computed by the pre-sync in positionWindows().  Invalidating
        // the prepared generation here would force _showWindowOverlay to
        // re-call updatePositions() on unsuppression with slightly different
        // theme-node measurements, causing a visible micro-shift at the end of
        // the opening animation.
        if (!this._windowClone._positionAnimating)
            this._windowClone._overlayPreparedGeneration = -1;
        if (!this._styleRefreshId) {
            this._styleRefreshId = Mainloop.idle_add(() => {
                this._styleRefreshId = 0;
                if (!this._destroyed && !this._hidden)
                    this._windowClone.myContainer?._showWindowOverlay?.(this._windowClone, false, false);
                return false;
            });
        }
    }
};
Signals.addSignalMethods(WindowOverlay.prototype);
