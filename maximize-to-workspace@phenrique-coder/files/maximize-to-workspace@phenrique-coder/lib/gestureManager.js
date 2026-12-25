const GLib = imports.gi.GLib;
const Main = imports.ui.main;

let GestureType = null;
let GestureDirection = null;
let actions = null;
let SwipeProgress = null;

try {
    const gestureTypes = imports.ui.gestures.gestureTypes;
    GestureType = gestureTypes.GestureType;
    GestureDirection = gestureTypes.GestureDirection;
    actions = imports.ui.gestures.actions;
    SwipeProgress = imports.ui.gestures.tracking.SwipeProgress;
} catch (e) {
    // Older Cinnamon versions without native gestures module
}

const VIEW_SWIPE_PERCENT = 70;
const MIN_SETTLE_MS = 220;
const FALLBACK_SHOW_DELAY_MS = 350;

var TwoStageGestureManager = class TwoStageGestureManager {
    constructor(uuid, settingsManager) {
        this._uuid = uuid;
        this._settingsManager = settingsManager;

        this._gesturesManager = null;
        this._origDefinitionFor = null;
        this._origMakeAction = null;
        this._patched = false;

        this._defOverviewToExpo = null;
        this._defExpoToOverview = null;
        this._activeTransitionDef = null;

        this._pendingSignalTarget = null;
        this._pendingSignalId = null;
        this._pendingFallbackTimerId = null;

        this._installPatch();
    }

    _installPatch() {
        if (
            this._patched ||
            !GestureType ||
            !GestureDirection ||
            !actions ||
            !SwipeProgress ||
            !Main.gesturesManager
        ) {
            return;
        }

        const gm = Main.gesturesManager;
        if (
            typeof gm.definition_for !== 'function' ||
            typeof actions.make_action !== 'function'
        ) {
            return;
        }

        this._defOverviewToExpo = {
            type: GestureType.SWIPE,
            direction: GestureDirection.UP,
            fingers: 3,
            action: 'MTW_OVERVIEW_TO_EXPO',
            custom_value: '',
            phase: 'follow'
        };

        this._defExpoToOverview = {
            type: GestureType.SWIPE,
            direction: GestureDirection.DOWN,
            fingers: 3,
            action: 'MTW_EXPO_TO_OVERVIEW',
            custom_value: '',
            phase: 'follow'
        };

        this._gesturesManager = gm;
        this._origDefinitionFor = gm.definition_for;
        this._origMakeAction = actions.make_action;

        const self = this;

        gm.definition_for = function(type, direction, fingers) {
            if (
                self._activeTransitionDef &&
                type === self._activeTransitionDef.type &&
                direction === self._activeTransitionDef.direction &&
                fingers === self._activeTransitionDef.fingers
            ) {
                return self._activeTransitionDef;
            }

            if (this.current_gesture != null) {
                return self._origDefinitionFor.call(this, type, direction, fingers);
            }

            if (
                self._settingsManager &&
                self._settingsManager.enableTwoStageSwipe &&
                type === GestureType.SWIPE &&
                fingers === 3
            ) {
                if (
                    direction === GestureDirection.UP &&
                    Main.overview &&
                    Main.overview.visible &&
                    !Main.overview.animationInProgress &&
                    !Main.overview.gestureInProgress &&
                    Main.expo &&
                    !Main.expo.visible
                ) {
                    return self._defOverviewToExpo;
                }

                if (
                    direction === GestureDirection.DOWN &&
                    Main.expo &&
                    Main.expo.visible &&
                    !Main.expo.animationInProgress &&
                    !Main.expo.gestureInProgress &&
                    Main.overview &&
                    !Main.overview.visible
                ) {
                    return self._defExpoToOverview;
                }
            }

            return self._origDefinitionFor.call(this, type, direction, fingers);
        };

        actions.make_action = function(settings, definition, device) {
            if (definition === self._defOverviewToExpo) {
                return self._createOverviewToExpoAction(definition);
            }

            if (definition === self._defExpoToOverview) {
                return self._createExpoToOverviewAction(definition);
            }

            return self._origMakeAction(settings, definition, device);
        };

        this._patched = true;
    }

    _closeOverviewImmediately() {
        if (!Main.overview || !Main.overview.visible) {
            return;
        }

        const prevAnim = Main.animations_enabled;
        try {
            Main.animations_enabled = false;
            Main.overview.hide();
            if (Main.overview.visible && Main.overview._group && typeof Main.overview._hideDone === 'function') {
                Main.overview._group.remove_all_transitions();
                Main.overview._hideDone();
            }
        } catch (e) {
            global.logError(`${this._uuid}: Error closing Overview before Expo gesture: ${e}`);
        } finally {
            Main.animations_enabled = prevAnim;
        }
    }

    _syncExpoActiveWorkspaceToOverviewGrid() {
        if (!Main.expo || !Main.expo._expo) {
            return;
        }

        const prevAnim = Main.animations_enabled;
        try {
            Main.animations_enabled = false;
            if (!Main.expo._expo.thumbnail_scale) {
                Main.expo._expo.get_allocation_box();
            }
            const activeWs = Main.expo._expo.lastActiveWorkspace;
            if (activeWs && typeof activeWs.overviewModeOn === 'function') {
                activeWs.overviewModeOn();
            }
        } catch (e) {
            // Ignore if Expo internals differ on older Cinnamon versions
        } finally {
            Main.animations_enabled = prevAnim;
        }
    }

    _showOverviewAlreadySpread() {
        if (!Main.overview || Main.overview.visible) {
            return;
        }

        const prevAnim = Main.animations_enabled;
        try {
            Main.animations_enabled = false;
            Main.overview.show();
        } catch (e) {
            global.logError(`${this._uuid}: Failed to show Overview after Expo: ${e}`);
        } finally {
            Main.animations_enabled = prevAnim;
        }
    }

    _clearPendingShow() {
        if (this._pendingSignalTarget && this._pendingSignalId) {
            try {
                this._pendingSignalTarget.disconnect(this._pendingSignalId);
            } catch (e) {}
        }
        this._pendingSignalTarget = null;
        this._pendingSignalId = null;

        if (this._pendingFallbackTimerId) {
            GLib.source_remove(this._pendingFallbackTimerId);
            this._pendingFallbackTimerId = null;
        }
    }

    _scheduleOverviewAfterExpoHidden() {
        if (!Main.expo || !Main.overview) {
            return;
        }

        this._clearPendingShow();

        let opened = false;
        const openOverview = () => {
            if (opened) {
                return;
            }
            opened = true;
            this._clearPendingShow();
            this._showOverviewAlreadySpread();
        };

        this._pendingSignalTarget = Main.expo;
        this._pendingSignalId = Main.expo.connect('hidden', () => {
            openOverview();
        });

        this._pendingFallbackTimerId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            FALLBACK_SHOW_DELAY_MS,
            () => {
                this._pendingFallbackTimerId = null;
                openOverview();
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    _createOverviewToExpoAction(definition) {
        const self = this;
        let swipe = null;
        let nonAnimatedFallback = false;

        return {
            definition: definition,
            threshold: 0,
            begin(_direction, percentage, time) {
                self._activeTransitionDef = definition;
                self._clearPendingShow();
                nonAnimatedFallback = false;

                if (!Main.animations_enabled) {
                    nonAnimatedFallback = true;
                    swipe = null;
                    return;
                }

                self._closeOverviewImmediately();

                if (!Main.expo || !Main.expo.gestureBegin()) {
                    swipe = null;
                    self._showOverviewAlreadySpread();
                    return;
                }

                // Force Expo's active workspace clone to already have its windows
                // spread in Overview grid mode on frame 0 (matching Overview),
                // instead of snapping windows back to overlapping desktop positions.
                self._syncExpoActiveWorkspaceToOverviewGrid();

                swipe = new SwipeProgress([0, 1], 0, 0, false);
                Main.expo.gestureUpdate(swipe.update(percentage / VIEW_SWIPE_PERCENT, time));
            },
            update(_direction, percentage, time) {
                if (!swipe || !Main.expo) {
                    return;
                }
                Main.expo.gestureUpdate(swipe.update(percentage / VIEW_SWIPE_PERCENT, time));
            },
            end(_direction, percentage, time) {
                self._activeTransitionDef = null;
                if (nonAnimatedFallback) {
                    nonAnimatedFallback = false;
                    if (percentage >= VIEW_SWIPE_PERCENT * 0.5 && Main.overview && Main.expo) {
                        self.transitionView(Main.overview, Main.expo);
                    }
                    return;
                }

                if (!swipe || !Main.expo) {
                    return;
                }

                swipe.update(percentage / VIEW_SWIPE_PERCENT, time);
                const [target, duration] = swipe.end(time);
                swipe = null;

                const finalTarget = target >= 0.5 ? 1 : 0;
                if (finalTarget === 0) {
                    self._scheduleOverviewAfterExpoHidden();
                }
                Main.expo.gestureEnd(finalTarget, Math.max(duration, MIN_SETTLE_MS));
            },
            cancel() {
                self._activeTransitionDef = null;
                nonAnimatedFallback = false;
                if (!swipe || !Main.expo) {
                    return;
                }

                const [target, duration] = swipe.cancel();
                swipe = null;

                const finalTarget = target >= 0.5 ? 1 : 0;
                if (finalTarget === 0) {
                    self._scheduleOverviewAfterExpoHidden();
                }
                Main.expo.gestureEnd(finalTarget, Math.max(duration, MIN_SETTLE_MS));
            }
        };
    }

    _createExpoToOverviewAction(definition) {
        const self = this;
        let swipe = null;
        let nonAnimatedFallback = false;

        return {
            definition: definition,
            threshold: 0,
            begin(_direction, percentage, time) {
                self._activeTransitionDef = definition;
                self._clearPendingShow();
                nonAnimatedFallback = false;

                if (!Main.animations_enabled) {
                    nonAnimatedFallback = true;
                    swipe = null;
                    return;
                }

                if (!Main.expo || !Main.expo.gestureBegin()) {
                    swipe = null;
                    return;
                }

                self._syncExpoActiveWorkspaceToOverviewGrid();

                swipe = new SwipeProgress([0, 1], 1, 1, false);
                Main.expo.gestureUpdate(swipe.update(1 - (percentage / VIEW_SWIPE_PERCENT), time));
            },
            update(_direction, percentage, time) {
                if (!swipe || !Main.expo) {
                    return;
                }
                Main.expo.gestureUpdate(swipe.update(1 - (percentage / VIEW_SWIPE_PERCENT), time));
            },
            end(_direction, percentage, time) {
                self._activeTransitionDef = null;
                if (nonAnimatedFallback) {
                    nonAnimatedFallback = false;
                    if (percentage >= VIEW_SWIPE_PERCENT * 0.5 && Main.expo && Main.overview) {
                        self.transitionView(Main.expo, Main.overview);
                    }
                    return;
                }

                if (!swipe || !Main.expo) {
                    return;
                }

                swipe.update(1 - (percentage / VIEW_SWIPE_PERCENT), time);
                const [target, duration] = swipe.end(time);
                swipe = null;

                const finalTarget = target >= 0.5 ? 1 : 0;
                if (finalTarget === 0) {
                    self._scheduleOverviewAfterExpoHidden();
                }
                Main.expo.gestureEnd(finalTarget, Math.max(duration, MIN_SETTLE_MS));
            },
            cancel() {
                self._activeTransitionDef = null;
                nonAnimatedFallback = false;
                if (!swipe || !Main.expo) {
                    return;
                }

                const [target, duration] = swipe.cancel();
                swipe = null;

                const finalTarget = target >= 0.5 ? 1 : 0;
                if (finalTarget === 0) {
                    self._scheduleOverviewAfterExpoHidden();
                }
                Main.expo.gestureEnd(finalTarget, Math.max(duration, MIN_SETTLE_MS));
            }
        };
    }

    transitionView(fromView, toView) {
        if (!fromView || !toView) {
            return;
        }

        this._clearPendingShow();

        if (fromView === Main.overview && toView === Main.expo) {
            this._closeOverviewImmediately();
            if (!Main.expo.visible) {
                Main.expo.show();
                this._syncExpoActiveWorkspaceToOverviewGrid();
            }
            return;
        }

        if (fromView === Main.expo && toView === Main.overview) {
            this._scheduleOverviewAfterExpoHidden();
            fromView.hide({ toScale: true });
            return;
        }

        fromView.hide();
        toView.show();
    }

    destroy() {
        this._clearPendingShow();
        this._activeTransitionDef = null;

        if (this._patched) {
            if (this._gesturesManager && this._origDefinitionFor) {
                this._gesturesManager.definition_for = this._origDefinitionFor;
            }
            if (actions && this._origMakeAction) {
                actions.make_action = this._origMakeAction;
            }
        }

        this._patched = false;
        this._gesturesManager = null;
        this._origDefinitionFor = null;
        this._origMakeAction = null;
        this._defOverviewToExpo = null;
        this._defExpoToOverview = null;
        this._settingsManager = null;
    }
};
