"use strict";
// panelBridge.ts - Runtime-only panel integration for Modern Overview.
//
// Keeps the panels visible like a dock while Overview is open, without
// changing files under /usr/share/cinnamon.
const Main = imports.ui.main;
const Mainloop = imports.mainloop;
const ShellGlobal = global;
const PanelLoc = {
    TOP: 0,
    BOTTOM: 1,
    LEFT: 2,
    RIGHT: 3
};
function _saveOwnDescriptor(object, name) {
    return {
        hadOwn: Object.prototype.hasOwnProperty.call(object, name),
        descriptor: Object.getOwnPropertyDescriptor(object, name)
    };
}
function _restoreOwnDescriptor(object, name, record) {
    if (!object || !record)
        return;
    try {
        if (record.hadOwn && record.descriptor)
            Object.defineProperty(object, name, record.descriptor);
        else
            Reflect.deleteProperty(object, name);
    }
    catch (error) {
        ShellGlobal.logWarning('Modern Overview: failed to restore ' + String(name) + ': ' + String(error));
    }
}
// A later extension can hook the same method and keep our wrapper inside its
// own. Its hook stays; the wrapper it kept then only calls the original.
function _restoreOwnHook(object, name, hook, record) {
    if (Object.getOwnPropertyDescriptor(object, name)?.value === hook)
        _restoreOwnDescriptor(object, name, record);
}
var PanelBridge = class PanelBridge {
    constructor() {
        this._manager = null;
        this._managerRecords = {};
        this._panelRecords = [];
        this._enabled = false;
        this._overviewMode = false;
        this._reconcileId = 0;
        this._settingsId = 0;
        this._monitorsId = 0;
    }
    enable() {
        if (this._enabled)
            return;
        this._manager = Main.panelManager;
        if (!this._manager)
            throw new Error('Main.panelManager is unavailable');
        this._enabled = true;
        try {
            this._patchManagerMethod('enterOverviewMode', () => {
                this._overviewMode = true;
                this._reconcilePanels();
            });
            this._patchManagerMethod('leaveOverviewMode', () => {
                this._overviewMode = false;
                this._forEachPanel((panel) => this._leavePanel(panel));
            });
            this._patchManagerMethod('getOverviewMonitorGeometry', (monitorIndex) => {
                const index = typeof monitorIndex === 'number' && Number.isFinite(monitorIndex)
                    ? Math.trunc(monitorIndex)
                    : 0;
                return this._getOverviewMonitorGeometry(index);
            });
            this._settingsId = ShellGlobal.settings.connect('changed::panels-enabled', () => this._queueReconcile());
            this._monitorsId = Main.layoutManager.connect('monitors-changed', () => this._queueReconcile());
        }
        catch (error) {
            this.disable();
            throw error;
        }
    }
    disable() {
        if (!this._enabled)
            return;
        this._overviewMode = false;
        if (this._reconcileId)
            Mainloop.source_remove(this._reconcileId);
        this._reconcileId = 0;
        if (this._settingsId)
            ShellGlobal.settings.disconnect(this._settingsId);
        if (this._monitorsId)
            Main.layoutManager.disconnect(this._monitorsId);
        this._settingsId = this._monitorsId = 0;
        try {
            this._forEachPanel((panel) => this._leavePanel(panel));
        }
        catch (error) {
            ShellGlobal.logWarning('Modern Overview: panel restore failed: ' + String(error));
        }
        for (let i = this._panelRecords.length - 1; i >= 0; i--)
            this._restorePanelRecord(this._panelRecords[i]);
        this._panelRecords = [];
        if (this._manager) {
            for (const [name, record] of Object.entries(this._managerRecords)) {
                record.retire();
                _restoreOwnHook(this._manager, name, record.call, record.original);
            }
        }
        this._managerRecords = {};
        this._manager = null;
        this._enabled = false;
    }
    _patchManagerMethod(name, callback) {
        const manager = this._manager;
        if (!manager)
            throw new Error('Panel manager unavailable while patching ' + name);
        const original = manager[name];
        let active = true;
        const call = function (...args) {
            if (active)
                return callback(...args);
            return typeof original === 'function' ? Reflect.apply(original, this, args) : undefined;
        };
        this._managerRecords[name] = { original: _saveOwnDescriptor(manager, name), call, retire() { active = false; } };
        manager[name] = call;
    }
    _queueReconcile() {
        if (!this._enabled || this._reconcileId)
            return;
        this._reconcileId = Mainloop.idle_add(() => {
            this._reconcileId = 0;
            if (this._enabled)
                this._reconcilePanels();
            return false;
        });
    }
    _reconcilePanels() {
        const current = new Set((this._manager?.panels || []).filter(panel => panel && !panel._destroyed));
        this._panelRecords = this._panelRecords.filter(record => {
            if (current.has(record.panel))
                return true;
            if (!record.panel._destroyed)
                this._leavePanel(record.panel);
            this._restorePanelRecord(record);
            return false;
        });
        if (this._overviewMode)
            this._forEachPanel(panel => this._enterPanel(panel));
    }
    _forEachPanel(callback) {
        const panels = this._manager?.panels;
        if (!panels)
            return;
        for (const panel of panels.slice()) {
            if (panel && !panel._destroyed)
                callback(panel);
        }
    }
    _findPanelRecord(panel) {
        for (const record of this._panelRecords) {
            if (record.panel === panel)
                return record;
        }
        return null;
    }
    _ensurePanelHooks(panel) {
        const existing = this._findPanelRecord(panel);
        if (existing)
            return existing;
        const originalUpdateVisibility = typeof panel._updatePanelVisibility === 'function'
            ? panel._updatePanelVisibility
            : undefined;
        const originalQueueVisibility = typeof panel._queueShowHidePanel === 'function'
            ? panel._queueShowHidePanel
            : undefined;
        const updateHook = function (...args) {
            if (this._modernOverviewMode) {
                this._shouldShow = true;
                return undefined;
            }
            if (originalUpdateVisibility)
                return Reflect.apply(originalUpdateVisibility, this, args);
            return undefined;
        };
        const queueHook = function (...args) {
            if (this._modernOverviewMode)
                return undefined;
            if (originalQueueVisibility)
                return Reflect.apply(originalQueueVisibility, this, args);
            return undefined;
        };
        const record = {
            panel,
            updateVisibility: _saveOwnDescriptor(panel, '_updatePanelVisibility'),
            queueVisibility: _saveOwnDescriptor(panel, '_queueShowHidePanel'),
            modernMode: _saveOwnDescriptor(panel, '_modernOverviewMode'),
            modernWasDisabled: _saveOwnDescriptor(panel, '_modernOverviewWasDisabled'),
            updateHook,
            queueHook,
            originalUpdateVisibility
        };
        panel._updatePanelVisibility = updateHook;
        panel._queueShowHidePanel = queueHook;
        panel._modernOverviewMode = false;
        panel._modernOverviewWasDisabled = false;
        this._panelRecords.push(record);
        return record;
    }
    _cancelPanelAnimations(panel) {
        const actors = [
            panel.actor,
            panel._leftBox,
            panel._centerBox,
            panel._rightBox
        ];
        for (const actor of actors) {
            if (!actor)
                continue;
            try {
                actor.remove_all_transitions();
            }
            catch (_error) { }
        }
    }
    _movePanelFullyOnscreen(panel) {
        const actor = panel.actor;
        if (!actor)
            return;
        const monitorIndex = typeof panel.monitorIndex === 'number' ? panel.monitorIndex : 0;
        const monitor = panel.monitor || Main.layoutManager.monitors?.[monitorIndex];
        if (!monitor)
            return;
        let x = actor.x;
        let y = actor.y;
        const topPanelHeight = typeof panel.toppanelHeight === 'number' ? panel.toppanelHeight : 0;
        switch (panel.panelPosition) {
            case PanelLoc.TOP:
                x = monitor.x;
                y = monitor.y;
                break;
            case PanelLoc.BOTTOM:
                x = monitor.x;
                y = monitor.y + monitor.height - actor.get_height();
                break;
            case PanelLoc.LEFT:
                x = monitor.x;
                y = monitor.y + topPanelHeight;
                break;
            case PanelLoc.RIGHT:
                x = monitor.x + monitor.width - actor.width;
                y = monitor.y + topPanelHeight;
                break;
        }
        actor.set_position(x, y);
    }
    _forcePanelVisible(panel) {
        const actor = panel.actor;
        if (!panel || panel._destroyed || !actor)
            return;
        const timerId = typeof panel._showHideTimer === 'number' ? panel._showHideTimer : 0;
        if (timerId) {
            try {
                Mainloop.source_remove(timerId);
            }
            catch (_error) { }
            panel._showHideTimer = 0;
        }
        this._cancelPanelAnimations(panel);
        actor.show();
        actor.opacity = 255;
        const boxes = [
            panel._leftBox,
            panel._centerBox,
            panel._rightBox
        ];
        for (const box of boxes) {
            if (!box)
                continue;
            box.show();
            box.opacity = 255;
        }
        this._movePanelFullyOnscreen(panel);
        panel._hidden = false;
        panel._shouldShow = true;
        if (typeof panel._setClipRegion === 'function')
            panel._setClipRegion(false);
    }
    _enterPanel(panel) {
        this._ensurePanelHooks(panel);
        if (panel._destroyed || panel._modernOverviewMode)
            return;
        panel._modernOverviewWasDisabled = !!panel._disabled;
        panel._modernOverviewMode = true;
        panel._disabled = false;
        // _forcePanelVisible cancels pending native slides before positioning.
        this._forcePanelVisible(panel);
        Main.layoutManager.updateChrome?.();
    }
    _leavePanel(panel) {
        const record = this._findPanelRecord(panel);
        if (!record || !panel._modernOverviewMode)
            return;
        panel._modernOverviewMode = false;
        panel._disabled = !!panel._modernOverviewWasDisabled;
        panel._modernOverviewWasDisabled = false;
        this._cancelPanelAnimations(panel);
        if (panel.actor) {
            panel.actor.show();
            // Entry already made the panel fully opaque. Do not schedule a
            // 255-to-255 transition on every exit; native visibility handling
            // below owns the actual auto-hide/intellihide restoration.
            panel.actor.opacity = 255;
        }
        const boxes = [
            panel._leftBox,
            panel._centerBox,
            panel._rightBox
        ];
        for (const box of boxes) {
            if (box)
                box.opacity = 255;
        }
        if (panel._disabled && typeof panel.disable === 'function') {
            panel.disable();
        }
        else if (panel._autohideSettings === 'false') {
            this._forcePanelVisible(panel);
        }
        else if (record.originalUpdateVisibility) {
            Reflect.apply(record.originalUpdateVisibility, panel, []);
        }
        Main.layoutManager.updateChrome?.();
    }
    _restorePanelRecord(record) {
        const panel = record.panel;
        try {
            this._leavePanel(panel);
        }
        catch (_error) { }
        _restoreOwnHook(panel, '_updatePanelVisibility', record.updateHook, record.updateVisibility);
        _restoreOwnHook(panel, '_queueShowHidePanel', record.queueHook, record.queueVisibility);
        _restoreOwnDescriptor(panel, '_modernOverviewMode', record.modernMode);
        _restoreOwnDescriptor(panel, '_modernOverviewWasDisabled', record.modernWasDisabled);
    }
    _getOverviewMonitorGeometry(monitorIndex) {
        const monitors = Main.layoutManager.monitors || [];
        const monitor = monitors[monitorIndex] || Main.layoutManager.primaryMonitor;
        if (!monitor)
            return { x: 0, y: 0, width: 1, height: 1 };
        const rect = {
            x: monitor.x,
            y: monitor.y,
            width: monitor.width,
            height: monitor.height
        };
        let panels = [];
        if (this._manager?.getPanelsInMonitor)
            panels = this._manager.getPanelsInMonitor(monitorIndex) || [];
        else if (this._manager?.panels)
            panels = this._manager.panels.filter((panel) => !!panel && panel.monitorIndex === monitorIndex);
        for (const panel of panels) {
            if (!panel?.actor)
                continue;
            switch (panel.panelPosition) {
                case PanelLoc.TOP: {
                    const size = Math.max(0, panel.actor.get_height());
                    rect.y += size;
                    rect.height -= size;
                    break;
                }
                case PanelLoc.BOTTOM:
                    rect.height -= Math.max(0, panel.actor.get_height());
                    break;
                case PanelLoc.LEFT: {
                    const size = Math.max(0, panel.actor.width);
                    rect.x += size;
                    rect.width -= size;
                    break;
                }
                case PanelLoc.RIGHT:
                    rect.width -= Math.max(0, panel.actor.width);
                    break;
            }
        }
        rect.width = Math.max(1, rect.width);
        rect.height = Math.max(1, rect.height);
        return rect;
    }
};
