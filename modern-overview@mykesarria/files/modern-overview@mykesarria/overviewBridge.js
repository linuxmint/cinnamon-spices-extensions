"use strict";
// overviewBridge.ts - Keeps Main.overview object identity stable while routing
// its public behavior to the Modern Overview implementation.
//
// Important: we do NOT replace stock state fields with JavaScript accessors.
// Cinnamon connected some callbacks to the stock Overview before extensions are
// loaded. Those bound callbacks must remain free to read/write their own object
// without accidentally mutating Modern Overview state. Instead we mirror the
// small set of externally-observed state fields at delegation/signal boundaries.
const Main = imports.ui.main;
const ShellGlobal = global;
const GObject = imports.gi.GObject;
const DELEGATED_METHODS = [
    'show',
    'showWorkspaces',
    'showTemporarily',
    'hide',
    'hideTemporarily',
    'toggle',
    'showAppGrid',
    'toggleAppGrid',
    'toggleAppsLauncher',
    'setScrollAdjustment',
    'beginWorkspaceSwipe',
    'cancelWorkspaceSwipe',
    // Cinnamon 6.8 followed swipes (ui/gestures/actions.js TrackedViewAction)
    // call these directly. Left on the stock object they would push the stock
    // modal and build its scene under Modern Overview's mirrored state.
    'gestureBegin',
    'gestureUpdate',
    'gestureEnd'
];
const MIRRORED_PROPERTIES = [
    // Keep this deliberately small. Private stock fields such as _shown are
    // left untouched so Cinnamon callbacks bound before extension loading do
    // not mistake the dormant stock Overview for the Modern Overview.
    'visible',
    'animationInProgress',
    'isAppGridVisible',
    'isSearchVisible'
];
const FORWARDED_SIGNALS = [
    'showing',
    'shown',
    'hiding',
    'hidden',
    'overview-background-button-press',
    'swipe-scroll-begin',
    'swipe-scroll-end'
];
const DESKTOP_TRIGGER_METHODS = [
    'toggle_desktop',
    'show_desktop'
];
function _saveOwnDescriptor(object, name) {
    return {
        hadOwn: Object.prototype.hasOwnProperty.call(object, name),
        descriptor: Object.getOwnPropertyDescriptor(object, name)
    };
}
function _restoreOwnDescriptor(object, name, record) {
    if (!record)
        return;
    if (record.hadOwn && record.descriptor)
        Object.defineProperty(object, name, record.descriptor);
    else
        Reflect.deleteProperty(object, name);
}
var OverviewBridge = class OverviewBridge {
    constructor(modernOverview) {
        this._workspaceManager = null;
        this._records = {};
        this._wrappers = {};
        this._wsRecords = {};
        this._wsWrappers = {};
        this._signalIds = [];
        this._wsShowingDesktopId = 0;
        this._handlingDesktopTrigger = false;
        this._enabled = false;
        // Cinnamon 6.8 TrackedWorkspaceSwitchAction reads Main.overview.workspacesView
        // while Main.overview.visible is mirrored true, then compares the same
        // object on each step. One scroller keeps that identity for the bridge.
        this._scroller = {
            workspaceScrollBegin: () => this._enabled ? this._modern.workspaceScrollBegin() : null,
            workspaceScrollUpdate: (progress) => {
                if (this._enabled)
                    this._modern.workspaceScrollUpdate(progress);
            },
            workspaceScrollEnd: (target, duration) => {
                if (this._enabled)
                    this._modern.workspaceScrollEnd(target, duration);
            }
        };
        this._scrollerRecord = null;
        this._modern = modernOverview;
        this._stock = Main.overview;
    }
    enable() {
        if (this._enabled)
            return;
        if (!this._stock || !this._modern)
            throw new Error('Overview bridge cannot start without both overview objects');
        const modern = this._modern;
        const stock = this._stock;
        this._enabled = true;
        try {
            for (const name of MIRRORED_PROPERTIES)
                this._records[name] = _saveOwnDescriptor(stock, name);
            for (const name of DELEGATED_METHODS) {
                this._records[name] = _saveOwnDescriptor(stock, name);
                const original = stock[name];
                let delegate = (...args) => {
                    let result;
                    try {
                        const modernMethod = modern[name];
                        if (typeof modernMethod === 'function')
                            result = Reflect.apply(modernMethod, modern, args);
                    }
                    finally {
                        this._syncState();
                    }
                    return result;
                };
                const call = function (...args) {
                    if (delegate)
                        return delegate(...args);
                    if (typeof original === 'function')
                        return Reflect.apply(original, this, args);
                    return undefined;
                };
                this._wrappers[name] = { call, retire() { delegate = null; } };
                stock[name] = call;
            }
            // Cinnamon 6.8 uses GObject signals with fixed parameter lists.
            // Modern Overview's own JS signals still carry their extra data.
            // Cinnamon 6.6's overview is a plain JS object whose inherited
            // $gtype is the boxed JSObject: signal_lookup() on it logs a
            // GLib CRITICAL per call. Only query real GObject instances.
            const rawType = stock.constructor.$gtype;
            let stockType = null;
            try {
                if (rawType && GObject.type_is_a(rawType, GObject.TYPE_OBJECT))
                    stockType = rawType;
            }
            catch (_error) { }
            for (const signalName of FORWARDED_SIGNALS) {
                const nativeId = stockType ? GObject.signal_lookup(signalName, stockType) : 0;
                const arity = nativeId ? GObject.signal_query(nativeId).n_params : undefined;
                const id = modern.connect(signalName, (_emitter, ...args) => {
                    this._syncState();
                    try {
                        stock.emit(signalName, ...(arity !== undefined && args.length > arity ? args.slice(0, arity) : args));
                    }
                    catch (error) {
                        ShellGlobal.logWarning('Modern Overview: signal forward failed (' + signalName + '): ' + String(error));
                    }
                });
                this._signalIds.push(id);
            }
            const stateId = modern.connect('state-changed', () => this._syncState());
            this._signalIds.push(stateId);
            this._enableDesktopBridge();
            this._syncState();
        }
        catch (error) {
            this.disable();
            throw error;
        }
    }
    disable() {
        if (!this._enabled)
            return;
        this._enabled = false;
        this._disableDesktopBridge();
        this._withdrawScroller();
        for (const signalId of this._signalIds) {
            try {
                this._modern.disconnect(signalId);
            }
            catch (_error) { }
        }
        this._signalIds = [];
        for (let i = DELEGATED_METHODS.length - 1; i >= 0; i--) {
            const name = DELEGATED_METHODS[i];
            const wrapper = this._wrappers[name];
            wrapper?.retire();
            // A later extension can retain our wrapper, which now calls stock.
            if (wrapper && Object.getOwnPropertyDescriptor(this._stock, name)?.value === wrapper.call) {
                try {
                    _restoreOwnDescriptor(this._stock, name, this._records[name]);
                }
                catch (_error) { }
            }
        }
        for (let i = MIRRORED_PROPERTIES.length - 1; i >= 0; i--) {
            const name = MIRRORED_PROPERTIES[i];
            try {
                _restoreOwnDescriptor(this._stock, name, this._records[name]);
            }
            catch (_error) { }
        }
        this._records = {};
        this._wrappers = {};
    }
    _enableDesktopBridge() {
        const rawWorkspaceManager = ShellGlobal.workspace_manager;
        const workspaceManager = rawWorkspaceManager && typeof rawWorkspaceManager === 'object'
            ? rawWorkspaceManager
            : null;
        this._workspaceManager = workspaceManager;
        if (!workspaceManager)
            return;
        // Capture raw show_desktop before wrapping so cornerbar's toggle_desktop
        // transitions to desktop cleanly instead of unminimizing windows behind Overview.
        const rawShowDesktop = typeof workspaceManager.show_desktop === 'function'
            ? workspaceManager.show_desktop
            : null;
        for (const name of DESKTOP_TRIGGER_METHODS) {
            const original = workspaceManager[name];
            if (typeof original !== 'function')
                continue;
            this._wsRecords[name] = _saveOwnDescriptor(workspaceManager, name);
            let active = (targetThis, ...args) => {
                if (!this._handlingDesktopTrigger && this._isModernActive()) {
                    this._handlingDesktopTrigger = true;
                    let result;
                    try {
                        const desktopMethod = name === 'toggle_desktop' && rawShowDesktop
                            ? rawShowDesktop
                            : original;
                        result = Reflect.apply(desktopMethod, targetThis, args);
                    }
                    finally {
                        this._handlingDesktopTrigger = false;
                    }
                    this._hideModernForDesktop();
                    this._syncState();
                    return result;
                }
                return Reflect.apply(original, targetThis, args);
            };
            const call = function (...args) {
                if (active)
                    return active(this, ...args);
                return Reflect.apply(original, this, args);
            };
            this._wsWrappers[name] = { call, retire() { active = null; } };
            workspaceManager[name] = call;
        }
        if (typeof workspaceManager.connect === 'function') {
            this._wsShowingDesktopId = workspaceManager.connect('showing-desktop-changed', () => {
                if (!this._enabled || this._handlingDesktopTrigger || !this._isModernActive())
                    return;
                this._hideModernForDesktop();
                this._syncState();
            });
        }
    }
    _disableDesktopBridge() {
        const workspaceManager = this._workspaceManager;
        if (this._wsShowingDesktopId && workspaceManager && typeof workspaceManager.disconnect === 'function') {
            try {
                workspaceManager.disconnect(this._wsShowingDesktopId);
            }
            catch (_error) { }
        }
        this._wsShowingDesktopId = 0;
        for (let i = DESKTOP_TRIGGER_METHODS.length - 1; i >= 0; i--) {
            const name = DESKTOP_TRIGGER_METHODS[i];
            const wrapper = this._wsWrappers[name];
            wrapper?.retire();
            if (workspaceManager && wrapper &&
                Object.getOwnPropertyDescriptor(workspaceManager, name)?.value === wrapper.call) {
                try {
                    _restoreOwnDescriptor(workspaceManager, name, this._wsRecords[name]);
                }
                catch (_error) { }
            }
        }
        this._workspaceManager = null;
        this._wsRecords = {};
        this._wsWrappers = {};
        this._handlingDesktopTrigger = false;
    }
    _isModernActive() {
        const modern = this._modern;
        if (!modern)
            return false;
        if (typeof modern.isOpenOrPending === 'function')
            return modern.isOpenOrPending();
        return Boolean(modern.visible || modern._shown || modern._shownTemporarily);
    }
    _hideModernForDesktop() {
        const modern = this._modern;
        if (!modern)
            return;
        if (typeof modern.closeForDesktop === 'function') {
            modern.closeForDesktop();
            return;
        }
        if (typeof modern._hideNow === 'function')
            modern._hideNow();
        else if (typeof modern.hide === 'function')
            modern.hide();
    }
    _syncState() {
        if (!this._enabled || !this._stock || !this._modern)
            return;
        for (const name of MIRRORED_PROPERTIES)
            this._stock[name] = this._modern[name];
        if (this._modern.visible)
            this._exposeScroller();
        else
            this._withdrawScroller();
    }
    // The stock field stays untouched while Modern Overview is closed; it is
    // only replaced while the mirrored `visible` tells Cinnamon to use it.
    _exposeScroller() {
        if (this._scrollerRecord || !this._stock)
            return;
        this._scrollerRecord = _saveOwnDescriptor(this._stock, 'workspacesView');
        Object.defineProperty(this._stock, 'workspacesView', {
            value: this._scroller, writable: true, configurable: true, enumerable: true
        });
    }
    _withdrawScroller() {
        const record = this._scrollerRecord;
        if (!record || !this._stock)
            return;
        this._scrollerRecord = null;
        if (Object.getOwnPropertyDescriptor(this._stock, 'workspacesView')?.value === this._scroller) {
            try {
                _restoreOwnDescriptor(this._stock, 'workspacesView', record);
            }
            catch (_error) { }
        }
    }
};
