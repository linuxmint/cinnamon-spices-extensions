/*
 * capsule-panels@Custom-Cinnamon (v0.1.8) — расширение капсул для панелей Cinnamon 6.x.
 * Совместимость: Linux Mint 22.3 (Cinnamon 6.x / 7.x, X11, 64-bit).
 * Только чистая стилизация существующих контейнеров _leftBox, _centerBox,
 * _rightBox у края экрана без плавающего режима, без изменения strut,
 * без патчей Panel.prototype и без устаревшего global.screen.
 */

const Main = imports.ui.main;
const Settings = imports.ui.settings;
const Panel = imports.ui.panel;
const St = imports.gi.St;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const GdkPixbuf = imports.gi.GdkPixbuf;

const LOG_PREFIX = '[capsule-panels]';
const BACKGROUND_SCHEMA = 'org.cinnamon.desktop.background';
const BACKGROUND_KEY = 'picture-uri';
const PANEL_ZONE_KEYS = ['_leftBox', '_centerBox', '_rightBox'];

const ANTI_LOOP_WINDOW_MS = 1000;
const ANTI_LOOP_MAX_HITS = 5;
const ANTI_LOOP_COOLDOWN_MS = 1200;

const MAX_FONT_DEPTH = 6;
const MAX_FONT_NODES = 200;

const CLASSES = {
    ROOT: 'capsule-panels-ext-root',
    HIDE_HOVER: 'capsule-panels-ext-hide-hover',
    POS_TOP: 'capsule-panels-ext-pos-top',
    POS_BOTTOM: 'capsule-panels-ext-pos-bottom',
    POS_LEFT: 'capsule-panels-ext-pos-left',
    POS_RIGHT: 'capsule-panels-ext-pos-right',
    ZONE: 'capsule-panels-ext-zone',
    HORIZONTAL: 'capsule-panels-ext-horizontal',
    VERTICAL: 'capsule-panels-ext-vertical',
    LEFT: 'capsule-panels-ext-left',
    CENTER: 'capsule-panels-ext-center',
    RIGHT: 'capsule-panels-ext-right',
    EMPTY: 'capsule-panels-ext-empty',
    BORDER_SOLID: 'capsule-panels-ext-border-solid',
    FONT_ACTIVE: 'capsule-panels-ext-font-active',
    FONT_TARGET: 'capsule-panels-ext-font-target'
};

const ALL_MANAGED_CLASSES = Object.values(CLASSES);
const POS_CLASSES = {
    top: CLASSES.POS_TOP,
    bottom: CLASSES.POS_BOTTOM,
    left: CLASSES.POS_LEFT,
    right: CLASSES.POS_RIGHT
};
const ZONE_CLASSES = {
    _leftBox: CLASSES.LEFT,
    _centerBox: CLASSES.CENTER,
    _rightBox: CLASSES.RIGHT
};

let _extensionInstance = null;

class CapsulePanelsExtension {
    constructor(metadata) {
        this._metadata = metadata;
        this._uuid = (metadata && metadata.uuid) ? metadata.uuid : 'capsule-panels@Custom-Cinnamon';
        this._enabled = false;
        this._settings = null;

        this._snapshots = new Map();
        this._fontRecords = new Map();
        this._expectedStyles = new Map();
        this._expectedClasses = new Map();

        this._activePanels = new Set();
        this._actorSignals = [];
        this._displaySignals = [];
        this._panelManagerSignals = [];
        this._layoutManagerSignals = [];
        this._themeSignals = [];

        this._bgSettings = null;
        this._bgChangedId = 0;
        this._wallpaperColorCache = new Map();
        this._activeWallpaperRgb = null;
        this._lastWallpaperUri = null;

        this._idleApplyId = 0;
        this._watchdogId = 0;
        this._cooldownTimeoutId = 0;
        this._pendingRewatch = false;
        this._isApplying = false;
        this._inCooldown = false;
        this._recoveryTimestamps = [];

        this._bindDefaults();
    }

    _bindDefaults() {
        this.applyTop = true;
        this.applyBottom = false;
        this.applyLeft = false;
        this.applyRight = false;

        this.capsuleBgColor = 'rgb(28, 34, 42)';
        this.capsuleBgOpacity = 76;
        this.capsuleBrightness = 0;
        this.capsuleContrast = 100;
        this.capsuleSaturation = 100;
        this.autoWallpaperTint = false;
        this.wallpaperTintStrength = 30;

        this.capsuleRadius = 14;
        this.capsuleOuterGap = 8;
        this.capsuleInnerPadding = 10;
        this.capsuleCrossPadding = 2;
        this.capsuleExtraWidth = 0;
        this.appletSpacing = 4;
        this.hideAppletHover = true;

        this.zoneFontEnabled = true;
        this.leftZoneFontSize = 10.0;
        this.centerZoneFontSize = 10.0;
        this.rightZoneFontSize = 10.0;

        this.borderWidth = 2;
        this.borderColorPrimary = 'rgb(110, 210, 255)';
        this.borderOpacity = 85;

        this.watchdogInterval = 2;
        this.debugLogging = false;
    }

    _log(message) {
        if (!this.debugLogging) {
            return;
        }
        try {
            global.log(LOG_PREFIX + ' ' + message);
        } catch (_e) {
            // Безопасный пропуск ошибки логгера.
        }
    }

    _warn(message) {
        try {
            if (typeof global.logWarning === 'function') {
                global.logWarning(LOG_PREFIX + ' ' + message);
            } else {
                global.log(LOG_PREFIX + ' [WARN] ' + message);
            }
        } catch (_e) {
            // Безопасный пропуск ошибки логгера.
        }
    }

    _error(message, err) {
        try {
            const detail = err ? (err.message || String(err)) : '';
            const full = LOG_PREFIX + ' ' + message + (detail ? ': ' + detail : '');
            if (typeof global.logError === 'function') {
                global.logError(full);
            } else {
                global.log(full);
            }
        } catch (_e) {
            // Безопасный пропуск ошибки логгера.
        }
    }

    enable() {
        if (this._enabled) {
            return;
        }
        this._enabled = true;
        this._log('Включение capsule-panels@Custom-Cinnamon v0.1.8');

        try {
            this._initSettings();
        } catch (err) {
            this._error('Не удалось инициализировать ExtensionSettings', err);
        }

        try {
            this._initWallpaperWatcher();
        } catch (err) {
            this._error('Не удалось подписаться на смену обоев', err);
        }

        this._connectEnvironmentSignals();
        this._applyAllPanels(true);
        this._restartWatchdog();
    }

    disable() {
        if (!this._enabled) {
            return;
        }
        this._enabled = false;
        this._log('Отключение capsule-panels@Custom-Cinnamon и полный откат акторов');

        this._removeSource('_idleApplyId');
        this._removeSource('_watchdogId');
        this._removeSource('_cooldownTimeoutId');
        this._pendingRewatch = false;
        this._inCooldown = false;
        this._recoveryTimestamps = [];

        this._disconnectWallpaperWatcher();
        this._disconnectEnvironmentSignals();
        this._restoreAllActors();

        this._wallpaperColorCache.clear();
        this._activeWallpaperRgb = null;
        this._lastWallpaperUri = null;
        this._isApplying = false;

        if (this._settings) {
            try {
                this._settings.finalize();
            } catch (err) {
                this._error('Ошибка finalize() у ExtensionSettings', err);
            }
            this._settings = null;
        }

        this._activePanels.clear();
        this._fontRecords.clear();
        this._expectedStyles.clear();
        this._expectedClasses.clear();
        this._log('Откат завершён успешно');
    }

    _removeSource(propName) {
        const id = this[propName];
        if (id && id > 0) {
            try {
                GLib.source_remove(id);
            } catch (_err) {
                // Источник мог уже завершиться.
            }
        }
        this[propName] = 0;
    }

    _initSettings() {
        this._settings = new Settings.ExtensionSettings(this, this._uuid);

        const onStyleChanged = () => {
            this._scheduleApply(false);
        };

        const onPanelsChanged = () => {
            this._scheduleApply(true);
        };

        const onWallpaperOptionChanged = () => {
            if (this.autoWallpaperTint) {
                this._refreshWallpaperColor(false);
            } else {
                this._activeWallpaperRgb = null;
            }
            this._scheduleApply(false);
        };

        const onWatchdogChanged = () => {
            this._restartWatchdog();
        };

        this._settings.bind('apply-top', 'applyTop', onPanelsChanged);
        this._settings.bind('apply-bottom', 'applyBottom', onPanelsChanged);
        this._settings.bind('apply-left', 'applyLeft', onPanelsChanged);
        this._settings.bind('apply-right', 'applyRight', onPanelsChanged);

        this._settings.bind('capsule-bg-color', 'capsuleBgColor', onStyleChanged);
        this._settings.bind('capsule-bg-opacity', 'capsuleBgOpacity', onStyleChanged);
        this._settings.bind('capsule-brightness', 'capsuleBrightness', onStyleChanged);
        this._settings.bind('capsule-contrast', 'capsuleContrast', onStyleChanged);
        this._settings.bind('capsule-saturation', 'capsuleSaturation', onStyleChanged);
        this._settings.bind('auto-wallpaper-tint', 'autoWallpaperTint', onWallpaperOptionChanged);
        this._settings.bind('wallpaper-tint-strength', 'wallpaperTintStrength', onStyleChanged);

        this._settings.bind('capsule-radius', 'capsuleRadius', onStyleChanged);
        this._settings.bind('capsule-outer-gap', 'capsuleOuterGap', onStyleChanged);
        this._settings.bind('capsule-inner-padding', 'capsuleInnerPadding', onStyleChanged);
        this._settings.bind('capsule-cross-padding', 'capsuleCrossPadding', onStyleChanged);
        this._settings.bind('capsule-extra-width', 'capsuleExtraWidth', onStyleChanged);
        this._settings.bind('applet-spacing', 'appletSpacing', onStyleChanged);
        this._settings.bind('hide-applet-hover', 'hideAppletHover', onStyleChanged);

        this._settings.bind('zone-font-enabled', 'zoneFontEnabled', onStyleChanged);
        this._settings.bind('left-zone-font-size', 'leftZoneFontSize', onStyleChanged);
        this._settings.bind('center-zone-font-size', 'centerZoneFontSize', onStyleChanged);
        this._settings.bind('right-zone-font-size', 'rightZoneFontSize', onStyleChanged);

        this._settings.bind('border-width', 'borderWidth', onStyleChanged);
        this._settings.bind('border-color-primary', 'borderColorPrimary', onStyleChanged);
        this._settings.bind('border-opacity', 'borderOpacity', onStyleChanged);

        this._settings.bind('watchdog-interval', 'watchdogInterval', onWatchdogChanged);
        this._settings.bind('debug-logging', 'debugLogging');
    }

    _scheduleApply(rewatchActors) {
        if (!this._enabled) {
            return;
        }
        if (rewatchActors) {
            this._pendingRewatch = true;
        }
        if (this._idleApplyId > 0) {
            return;
        }
        this._idleApplyId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._idleApplyId = 0;
            if (!this._enabled) {
                return GLib.SOURCE_REMOVE;
            }
            const shouldRewatch = Boolean(this._pendingRewatch);
            this._pendingRewatch = false;
            this._applyAllPanels(shouldRewatch);
            return GLib.SOURCE_REMOVE;
        });
    }

    _restartWatchdog() {
        this._removeSource('_watchdogId');
        if (!this._enabled) {
            return;
        }
        const seconds = Math.max(0, Math.min(30, Math.round(Number(this.watchdogInterval) || 0)));
        if (seconds <= 0) {
            this._log('Таймер проверки стилей отключён (watchdog-interval = 0)');
            return;
        }
        this._watchdogId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            if (!this._enabled) {
                this._watchdogId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._verifyAndRepairStyles('watchdog');
            return GLib.SOURCE_CONTINUE;
        });
        this._log('Таймер проверки стилей запущен с интервалом ' + seconds + ' с');
    }

    _canTriggerRecovery() {
        if (this._inCooldown) {
            return false;
        }
        const now = GLib.get_monotonic_time() / 1000;
        const threshold = now - ANTI_LOOP_WINDOW_MS;
        this._recoveryTimestamps = this._recoveryTimestamps.filter(t => t >= threshold);
        if (this._recoveryTimestamps.length >= ANTI_LOOP_MAX_HITS) {
            this._inCooldown = true;
            this._warn('Сработала защита от цикла перезаписи стилей, пауза ' + ANTI_LOOP_COOLDOWN_MS + ' мс');
            this._removeSource('_cooldownTimeoutId');
            this._cooldownTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ANTI_LOOP_COOLDOWN_MS, () => {
                this._cooldownTimeoutId = 0;
                this._inCooldown = false;
                this._recoveryTimestamps = [];
                if (this._enabled) {
                    this._verifyAndRepairStyles('cooldown-end');
                }
                return GLib.SOURCE_REMOVE;
            });
            return false;
        }
        this._recoveryTimestamps.push(now);
        return true;
    }

    _verifyAndRepairStyles(reason) {
        if (!this._enabled || this._isApplying) {
            return;
        }

        let needsRepair = false;
        const panels = this._getSelectedPanels();

        if (panels.length !== this._activePanels.size) {
            needsRepair = true;
        } else {
            for (const entry of panels) {
                if (!this._activePanels.has(entry.panel)) {
                    needsRepair = true;
                    break;
                }
            }
        }

        if (!needsRepair) {
            for (const [actor, expectedStyle] of this._expectedStyles.entries()) {
                if (!this._isActorAlive(actor)) {
                    needsRepair = true;
                    break;
                }
                try {
                    const currentStyle = (typeof actor.get_style === 'function') ? (actor.get_style() || '') : '';
                    if (this._normalizeStyle(currentStyle) !== this._normalizeStyle(expectedStyle)) {
                        needsRepair = true;
                        break;
                    }
                    const expectedClasses = this._expectedClasses.get(actor);
                    if (expectedClasses && typeof actor.has_style_class_name === 'function') {
                        for (const cls of expectedClasses) {
                            if (!actor.has_style_class_name(cls)) {
                                needsRepair = true;
                                break;
                            }
                        }
                    }
                    if (needsRepair) {
                        break;
                    }
                } catch (_err) {
                    needsRepair = true;
                    break;
                }
            }
        }

        if (!needsRepair && this.zoneFontEnabled) {
            for (const [actor, rec] of this._fontRecords.entries()) {
                if (!this._isActorAlive(actor)) {
                    needsRepair = true;
                    break;
                }
                try {
                    const currentStyle = (typeof actor.get_style === 'function') ? (actor.get_style() || '') : '';
                    if (this._normalizeStyle(currentStyle) !== this._normalizeStyle(rec.appliedStyle || '')) {
                        needsRepair = true;
                        break;
                    }
                    if (typeof actor.has_style_class_name === 'function' &&
                        !actor.has_style_class_name(CLASSES.FONT_TARGET)) {
                        needsRepair = true;
                        break;
                    }
                } catch (_err) {
                    needsRepair = true;
                    break;
                }
            }
        }

        if (needsRepair && this._canTriggerRecovery()) {
            this._log('Обнаружена перезапись стилей (' + reason + ') — восстановление');
            this._applyAllPanels(true);
        }
    }

    _connectEnvironmentSignals() {
        try {
            if (global.display && typeof global.display.connect === 'function') {
                const id = global.display.connect('workareas-changed', () => {
                    this._scheduleApply(true);
                });
                this._displaySignals.push(id);
            }
        } catch (err) {
            this._warn('Не удалось подписаться на global.display::workareas-changed: ' + err.message);
        }

        try {
            const manager = Main.panelManager;
            if (manager && typeof manager.connect === 'function') {
                const id = manager.connect('monitors-changed', () => {
                    this._log('Получен сигнал monitors-changed — переприменяем стили');
                    this._scheduleApply(true);
                });
                this._panelManagerSignals.push(id);
            }
        } catch (_err) {
            // В некоторых версиях Cinnamon panelManager не излучает monitors-changed.
        }

        try {
            const layout = Main.layoutManager;
            if (layout && typeof layout.connect === 'function') {
                const id = layout.connect('monitors-changed', () => {
                    this._scheduleApply(true);
                });
                this._layoutManagerSignals.push(id);
            }
        } catch (_err) {
            // Безопасно пропускаем.
        }

        try {
            if (global.stage && St && St.ThemeContext && typeof St.ThemeContext.get_for_stage === 'function') {
                const themeContext = St.ThemeContext.get_for_stage(global.stage);
                if (themeContext && typeof themeContext.connect === 'function') {
                    const id = themeContext.connect('changed', () => {
                        this._log('Сменилась тема оболочки — повторное применение капсул');
                        this._scheduleApply(true);
                    });
                    this._themeSignals.push({ obj: themeContext, id });
                }
            }
        } catch (_err) {
            // Безопасно пропускаем.
        }
    }

    _disconnectEnvironmentSignals() {
        if (global.display) {
            for (const id of this._displaySignals) {
                try {
                    global.display.disconnect(id);
                } catch (_err) {
                    // Сигнал мог быть снят системой.
                }
            }
        }
        this._displaySignals = [];

        if (Main.panelManager && typeof Main.panelManager.disconnect === 'function') {
            for (const id of this._panelManagerSignals) {
                try {
                    Main.panelManager.disconnect(id);
                } catch (_err) {
                    // Безопасно пропускаем.
                }
            }
        }
        this._panelManagerSignals = [];

        if (Main.layoutManager && typeof Main.layoutManager.disconnect === 'function') {
            for (const id of this._layoutManagerSignals) {
                try {
                    Main.layoutManager.disconnect(id);
                } catch (_err) {
                    // Безопасно пропускаем.
                }
            }
        }
        this._layoutManagerSignals = [];

        for (const entry of this._themeSignals) {
            try {
                if (entry.obj && typeof entry.obj.disconnect === 'function') {
                    entry.obj.disconnect(entry.id);
                }
            } catch (_err) {
                // Безопасно пропускаем.
            }
        }
        this._themeSignals = [];
    }

    _initWallpaperWatcher() {
        const schemaSource = Gio.SettingsSchemaSource.get_default();
        if (!schemaSource || !schemaSource.lookup(BACKGROUND_SCHEMA, true)) {
            this._warn('Схема ' + BACKGROUND_SCHEMA + ' не найдена, оттенок обоев недоступен');
            return;
        }

        this._bgSettings = new Gio.Settings({ schema_id: BACKGROUND_SCHEMA });
        this._bgChangedId = this._bgSettings.connect('changed::' + BACKGROUND_KEY, () => {
            this._log('Обнаружена смена обоев (' + BACKGROUND_KEY + ')');
            if (this.autoWallpaperTint) {
                this._refreshWallpaperColor(true);
                this._scheduleApply(false);
            }
        });

        if (this.autoWallpaperTint) {
            this._refreshWallpaperColor(false);
        }
    }

    _disconnectWallpaperWatcher() {
        if (this._bgSettings && this._bgChangedId > 0) {
            try {
                this._bgSettings.disconnect(this._bgChangedId);
            } catch (err) {
                this._error('Ошибка отключения сигнала обоев', err);
            }
        }
        this._bgChangedId = 0;
        this._bgSettings = null;
    }

    _refreshWallpaperColor(forceReload) {
        if (!this._bgSettings) {
            this._activeWallpaperRgb = null;
            return;
        }

        let uri = '';
        try {
            uri = this._bgSettings.get_string(BACKGROUND_KEY) || '';
        } catch (err) {
            this._error('Ошибка чтения picture-uri', err);
            return;
        }

        if (!uri) {
            this._activeWallpaperRgb = null;
            this._lastWallpaperUri = null;
            return;
        }

        if (!forceReload && uri === this._lastWallpaperUri && this._wallpaperColorCache.has(uri)) {
            this._activeWallpaperRgb = this._wallpaperColorCache.get(uri);
            return;
        }

        if (!forceReload && this._wallpaperColorCache.has(uri)) {
            this._lastWallpaperUri = uri;
            this._activeWallpaperRgb = this._wallpaperColorCache.get(uri);
            this._log('Оттенок обоев взят из кэша: ' + this._rgbToString(this._activeWallpaperRgb));
            return;
        }

        const filePath = this._uriToLocalPath(uri);
        if (!filePath) {
            this._warn('Неподдерживаемый URI обоев: ' + uri);
            this._activeWallpaperRgb = null;
            return;
        }

        if (filePath.toLowerCase().endsWith('.xml')) {
            this._warn('Динамические XML-обои не анализируются напрямую: ' + filePath);
            this._activeWallpaperRgb = null;
            return;
        }

        if (!GLib.file_test(filePath, GLib.FileTest.EXISTS)) {
            this._warn('Файл обоев не найден: ' + filePath);
            this._activeWallpaperRgb = null;
            return;
        }

        try {
            const rgb = this._sampleAverageColor(filePath);
            if (rgb) {
                this._wallpaperColorCache.set(uri, rgb);
                this._lastWallpaperUri = uri;
                this._activeWallpaperRgb = rgb;
                this._log('Вычислен и кэширован оттенок обоев: ' + this._rgbToString(rgb));
            }
        } catch (err) {
            this._error('Ошибка анализа обоев через GdkPixbuf', err);
            this._activeWallpaperRgb = null;
        }
    }

    _uriToLocalPath(uri) {
        try {
            if (uri.startsWith('file://')) {
                const [path] = GLib.filename_from_uri(uri);
                return path;
            }
            if (uri.startsWith('/')) {
                return uri;
            }
        } catch (err) {
            this._error('Не удалось разобрать URI обоев', err);
        }
        return null;
    }

    _sampleAverageColor(filePath) {
        const pixbuf = GdkPixbuf.Pixbuf.new_from_file_at_scale(filePath, 32, 32, true);
        if (!pixbuf) {
            return null;
        }

        const width = pixbuf.get_width();
        const height = pixbuf.get_height();
        const nChannels = pixbuf.get_n_channels();
        const rowstride = pixbuf.get_rowstride();
        const hasAlpha = pixbuf.get_has_alpha();

        let pixels = null;
        if (typeof pixbuf.read_pixel_bytes === 'function') {
            const gbytes = pixbuf.read_pixel_bytes();
            if (gbytes && typeof gbytes.get_data === 'function') {
                pixels = gbytes.get_data();
            }
        }
        if (!pixels && typeof pixbuf.get_pixels === 'function') {
            pixels = pixbuf.get_pixels();
        }

        if (!pixels || width <= 0 || height <= 0 || nChannels < 3) {
            return null;
        }

        let totalR = 0;
        let totalG = 0;
        let totalB = 0;
        let count = 0;

        for (let y = 0; y < height; y++) {
            const rowOffset = y * rowstride;
            for (let x = 0; x < width; x++) {
                const idx = rowOffset + x * nChannels;
                if (idx + 2 >= pixels.length) {
                    continue;
                }
                if (hasAlpha && nChannels >= 4 && pixels[idx + 3] < 16) {
                    continue;
                }
                totalR += pixels[idx];
                totalG += pixels[idx + 1];
                totalB += pixels[idx + 2];
                count++;
            }
        }

        if (count === 0) {
            return null;
        }

        return {
            r: Math.round(totalR / count),
            g: Math.round(totalG / count),
            b: Math.round(totalB / count)
        };
    }

    _isActorAlive(actor) {
        if (!actor) {
            return false;
        }
        try {
            if (typeof actor.is_finalized === 'function' && actor.is_finalized()) {
                return false;
            }
            return true;
        } catch (_err) {
            return false;
        }
    }

    _getPanelLocation(panel) {
        if (!panel) {
            return 'unknown';
        }
        try {
            const pos = panel.panelPosition;
            if (Panel && Panel.PanelLoc) {
                if (pos === Panel.PanelLoc.top) return 'top';
                if (pos === Panel.PanelLoc.bottom) return 'bottom';
                if (pos === Panel.PanelLoc.left) return 'left';
                if (pos === Panel.PanelLoc.right) return 'right';
            }
            if (pos === 0) return 'top';
            if (pos === 1) return 'bottom';
            if (pos === 2) return 'left';
            if (pos === 3) return 'right';
        } catch (_err) {
            // Пробуем резервное определение по классам актора.
        }
        try {
            const actor = panel.actor;
            if (this._isActorAlive(actor) && typeof actor.has_style_class_name === 'function') {
                if (actor.has_style_class_name('panel-top')) return 'top';
                if (actor.has_style_class_name('panel-bottom')) return 'bottom';
                if (actor.has_style_class_name('panel-left')) return 'left';
                if (actor.has_style_class_name('panel-right')) return 'right';
            }
        } catch (_err) {
            // Безопасный пропуск.
        }
        return 'unknown';
    }

    _isLocationSelected(location) {
        if (location === 'top') return Boolean(this.applyTop);
        if (location === 'bottom') return Boolean(this.applyBottom);
        if (location === 'left') return Boolean(this.applyLeft);
        if (location === 'right') return Boolean(this.applyRight);
        return false;
    }

    _isPanelVertical(panel, location) {
        if (location === 'left' || location === 'right') {
            return true;
        }
        try {
            if (typeof panel.is_vertical === 'boolean') {
                return panel.is_vertical;
            }
            if (typeof panel._vertical === 'boolean') {
                return panel._vertical;
            }
            const leftBox = panel._leftBox;
            if (leftBox && typeof leftBox.get_vertical === 'function') {
                return Boolean(leftBox.get_vertical());
            }
            if (leftBox && typeof leftBox.vertical === 'boolean') {
                return leftBox.vertical;
            }
        } catch (_err) {
            // По умолчанию считаем панель горизонтальной.
        }
        return false;
    }

    _getSelectedPanels() {
        const result = [];
        const manager = Main.panelManager;
        if (!manager || !Array.isArray(manager.panels)) {
            this._warn('Main.panelManager.panels недоступен');
            return result;
        }

        const panels = manager.panels;
        for (let i = 0; i < panels.length; i++) {
            const candidate = panels[i];
            if (!candidate || !this._isActorAlive(candidate.actor)) {
                continue;
            }
            const location = this._getPanelLocation(candidate);
            if (this._isLocationSelected(location)) {
                result.push({ panel: candidate, index: i, location });
            }
        }
        return result;
    }

    _snapshotActor(actor) {
        if (!this._isActorAlive(actor) || this._snapshots.has(actor)) {
            return;
        }
        try {
            const originalStyle = typeof actor.get_style === 'function' ? actor.get_style() : null;
            const existingClasses = new Set();
            if (typeof actor.has_style_class_name === 'function') {
                for (const cls of ALL_MANAGED_CLASSES) {
                    if (actor.has_style_class_name(cls)) {
                        existingClasses.add(cls);
                    }
                }
            }
            this._snapshots.set(actor, {
                style: originalStyle,
                existingClasses,
                addedClasses: new Set()
            });
        } catch (err) {
            this._error('Не удалось сохранить снимок актора', err);
        }
    }

    _applyActorClasses(actor, enabledClassesSet) {
        if (!this._isActorAlive(actor)) {
            return;
        }
        this._snapshotActor(actor);
        const snap = this._snapshots.get(actor);
        this._expectedClasses.set(actor, new Set(enabledClassesSet));

        for (const cls of ALL_MANAGED_CLASSES) {
            if (cls === CLASSES.FONT_TARGET) {
                continue;
            }
            const want = enabledClassesSet.has(cls);
            try {
                const has = typeof actor.has_style_class_name === 'function' && actor.has_style_class_name(cls);
                if (want) {
                    if (!has && typeof actor.add_style_class_name === 'function') {
                        actor.add_style_class_name(cls);
                        if (snap) {
                            snap.addedClasses.add(cls);
                        }
                    }
                } else if (has && (!snap || !snap.existingClasses.has(cls))) {
                    if (typeof actor.remove_style_class_name === 'function') {
                        actor.remove_style_class_name(cls);
                    }
                    if (snap) {
                        snap.addedClasses.delete(cls);
                    }
                }
            } catch (err) {
                this._error('Ошибка обновления CSS-класса ' + cls, err);
            }
        }
    }

    _applyActorStyle(actor, styleString) {
        if (!this._isActorAlive(actor)) {
            return;
        }
        this._snapshotActor(actor);
        const target = styleString || '';
        this._expectedStyles.set(actor, target);
        try {
            const current = (typeof actor.get_style === 'function') ? (actor.get_style() || '') : '';
            if (this._normalizeStyle(current) !== this._normalizeStyle(target)) {
                actor.set_style(target || null);
            }
        } catch (err) {
            this._error('Ошибка применения inline-стиля', err);
        }
    }

    _disconnectActorSignals() {
        for (const entry of this._actorSignals) {
            try {
                if (this._isActorAlive(entry.actor) && entry.id > 0) {
                    entry.actor.disconnect(entry.id);
                }
            } catch (_err) {
                // Актор мог быть уничтожен оболочкой.
            }
        }
        this._actorSignals = [];
    }

    _restoreActor(actor) {
        const snap = this._snapshots.get(actor);
        if (!snap) {
            return false;
        }
        this._snapshots.delete(actor);
        this._expectedStyles.delete(actor);
        this._expectedClasses.delete(actor);

        if (!this._isActorAlive(actor)) {
            return false;
        }
        try {
            for (const cls of snap.addedClasses) {
                if (typeof actor.has_style_class_name === 'function' && actor.has_style_class_name(cls)) {
                    actor.remove_style_class_name(cls);
                }
            }
            if (typeof actor.set_style === 'function') {
                actor.set_style(snap.style || null);
            }
            return true;
        } catch (err) {
            this._error('Ошибка отката актора', err);
            return false;
        }
    }

    _restoreFontRecordsForSet(keepSet) {
        for (const [actor, rec] of Array.from(this._fontRecords.entries())) {
            if (keepSet && keepSet.has(actor)) {
                continue;
            }
            this._restoreSingleFontRecord(actor, rec);
            this._fontRecords.delete(actor);
        }
    }

    _restoreSingleFontRecord(actor, rec) {
        if (!this._isActorAlive(actor)) {
            return;
        }
        try {
            if (rec.addedClass && typeof actor.has_style_class_name === 'function' &&
                actor.has_style_class_name(CLASSES.FONT_TARGET)) {
                actor.remove_style_class_name(CLASSES.FONT_TARGET);
            }
            const current = (typeof actor.get_style === 'function') ? (actor.get_style() || '') : '';
            const restored = this._mergeFontSizeDeclaration(current, rec.originalFontSize);
            if (this._normalizeStyle(current) !== this._normalizeStyle(restored)) {
                actor.set_style(restored || null);
            }
        } catch (_err) {
            // Актор мог стать недоступным при закрытии апплета.
        }
    }

    _restoreAllActors() {
        this._disconnectActorSignals();
        this._restoreFontRecordsForSet(null);

        let restoredCount = 0;
        for (const actor of Array.from(this._snapshots.keys())) {
            if (this._restoreActor(actor)) {
                restoredCount++;
            }
        }

        this._snapshots.clear();
        this._expectedStyles.clear();
        this._expectedClasses.clear();
        this._activePanels.clear();

        if (restoredCount > 0) {
            this._log('Восстановлено исходных акторов: ' + restoredCount);
        }
    }

    _applyAllPanels(rewatchActors) {
        if (!this._enabled || this._isApplying) {
            return;
        }
        this._isApplying = true;

        try {
            const selected = this._getSelectedPanels();
            const nextPanels = new Set(selected.map(e => e.panel));
            const keepActors = new Set();

            for (const entry of selected) {
                keepActors.add(entry.panel.actor);
                for (const key of PANEL_ZONE_KEYS) {
                    const box = entry.panel[key];
                    if (this._isActorAlive(box)) {
                        keepActors.add(box);
                    }
                }
            }

            // Откатываем акторы панелей, которые были сняты с выбора.
            for (const actor of Array.from(this._snapshots.keys())) {
                if (!keepActors.has(actor)) {
                    this._restoreActor(actor);
                }
            }

            const touchedFontActors = new Set();

            for (const entry of selected) {
                const { panel, index, location } = entry;
                const isVertical = this._isPanelVertical(panel, location);
                try {
                    this._stylePanelActor(panel.actor, location);
                } catch (err) {
                    this._error('Ошибка стилизации актора панели #' + index, err);
                }

                for (const zoneKey of PANEL_ZONE_KEYS) {
                    const box = panel[zoneKey];
                    if (!this._isActorAlive(box)) {
                        continue;
                    }
                    try {
                        this._styleZoneBox(box, zoneKey, isVertical, touchedFontActors);
                    } catch (err) {
                        this._error('Ошибка стилизации зоны ' + zoneKey + ' панели #' + index, err);
                    }
                }
            }

            // Откатываем шрифты у акторов, которые больше не попадают под управление.
            this._restoreFontRecordsForSet(touchedFontActors);

            let panelsSetChanged = nextPanels.size !== this._activePanels.size;
            if (!panelsSetChanged) {
                for (const p of nextPanels) {
                    if (!this._activePanels.has(p)) {
                        panelsSetChanged = true;
                        break;
                    }
                }
            }

            this._activePanels = nextPanels;
            if (rewatchActors || panelsSetChanged) {
                this._watchSelectedPanels(selected);
            }
        } finally {
            this._isApplying = false;
        }
    }

    _watchSelectedPanels(selected) {
        this._disconnectActorSignals();

        const connectGuard = (actor, sigName) => {
            if (!this._isActorAlive(actor) || typeof actor.connect !== 'function') {
                return;
            }
            try {
                const id = actor.connect(sigName, () => {
                    if (!this._enabled || this._isApplying) {
                        return;
                    }
                    if (sigName === 'actor-added' || sigName === 'actor-removed') {
                        this._scheduleApply(false);
                    } else {
                        this._verifyAndRepairStyles(sigName);
                    }
                });
                this._actorSignals.push({ actor, id });
            } catch (_err) {
                // Сигнал может отсутствовать в конкретной сборке St/Clutter.
            }
        };

        for (const entry of selected) {
            const panel = entry.panel;
            connectGuard(panel.actor, 'style-changed');
            connectGuard(panel.actor, 'notify::allocation');

            for (const zoneKey of PANEL_ZONE_KEYS) {
                const box = panel[zoneKey];
                if (!this._isActorAlive(box)) {
                    continue;
                }
                connectGuard(box, 'style-changed');
                connectGuard(box, 'notify::allocation');
                connectGuard(box, 'actor-added');
                connectGuard(box, 'actor-removed');
            }
        }
    }

    _stylePanelActor(actor, location) {
        const classes = new Set([CLASSES.ROOT]);
        if (this.hideAppletHover) {
            classes.add(CLASSES.HIDE_HOVER);
        }
        const posClass = POS_CLASSES[location];
        if (posClass) {
            classes.add(posClass);
        }
        this._applyActorClasses(actor, classes);

        const rootStyle = [
            'background-color: transparent;',
            'background-gradient-direction: none;',
            'background-image: none;',
            'border-width: 0px;',
            'border-color: transparent;',
            'box-shadow: none;',
            'margin: 0px;',
            'padding: 0px;',
            'border-radius: 0px;'
        ].join(' ');

        this._applyActorStyle(actor, rootStyle);
    }

    _isZonePopulated(box) {
        if (!this._isActorAlive(box)) {
            return false;
        }
        try {
            if (typeof box.get_children !== 'function') {
                return true;
            }
            const children = box.get_children();
            if (!Array.isArray(children) || children.length === 0) {
                return false;
            }
            for (const child of children) {
                if (this._isActorAlive(child) && child.visible !== false) {
                    return true;
                }
            }
            return false;
        } catch (_err) {
            return true;
        }
    }

    _styleZoneBox(box, zoneKey, isVertical, touchedFontActors) {
        const populated = this._isZonePopulated(box);
        const classes = new Set([
            CLASSES.ZONE,
            isVertical ? CLASSES.VERTICAL : CLASSES.HORIZONTAL,
            ZONE_CLASSES[zoneKey] || CLASSES.CENTER
        ]);

        if (!populated) {
            classes.add(CLASSES.EMPTY);
            this._applyActorClasses(box, classes);
            this._applyActorStyle(box, [
                'background-color: transparent;',
                'background-gradient-direction: none;',
                'background-image: none;',
                'border-style: solid;',
                'border-top-width: 0px;',
                'border-right-width: 0px;',
                'border-bottom-width: 0px;',
                'border-left-width: 0px;',
                'border-top-color: transparent;',
                'border-right-color: transparent;',
                'border-bottom-color: transparent;',
                'border-left-color: transparent;',
                'box-shadow: none;',
                'padding: 0px;',
                'margin: 0px;',
                'border-radius: 0px;'
            ].join(' '));
            return;
        }

        classes.add(CLASSES.BORDER_SOLID);
        if (this.zoneFontEnabled) {
            classes.add(CLASSES.FONT_ACTIVE);
        }
        this._applyActorClasses(box, classes);

        const styleStr = this._buildZoneCapsuleStyle(zoneKey, isVertical);
        this._applyActorStyle(box, styleStr);

        if (this.zoneFontEnabled) {
            const ptSize = this._getZoneFontSize(zoneKey);
            this._applyZoneFontSize(box, ptSize, touchedFontActors);
        }
    }

    _buildZoneCapsuleStyle(zoneKey, isVertical) {
        const radius = Math.max(0, Math.min(32, Math.round(Number(this.capsuleRadius) || 0)));
        const outerGap = Math.max(0, Math.min(32, Math.round(Number(this.capsuleOuterGap) || 0)));
        const innerPad = Math.max(0, Math.min(32, Math.round(Number(this.capsuleInnerPadding) || 0)));
        const crossPad = Math.max(0, Math.min(16, Math.round(Number(this.capsuleCrossPadding) || 0)));
        const extraWidth = Math.max(0, Math.min(64, Math.round(Number(this.capsuleExtraWidth) || 0)));
        const spacing = Math.max(0, Math.min(24, Math.round(Number(this.appletSpacing) || 0)));

        const bgOpacity = this._clamp01((Number(this.capsuleBgOpacity) || 0) / 100);
        const bgRgb = this._computeBackgroundRgb();

        const borderWidth = Math.max(0, Math.min(8, Math.round(Number(this.borderWidth) || 0)));
        const borderOpacity = this._clamp01((Number(this.borderOpacity) || 0) / 100);
        const borderRgb = this._parseColor(this.borderColorPrimary, { r: 110, g: 210, b: 255 });
        const borderColorCss = (borderWidth > 0 && borderOpacity > 0)
            ? 'rgba(' + borderRgb.r + ', ' + borderRgb.g + ', ' + borderRgb.b + ', ' + borderOpacity.toFixed(2) + ')'
            : 'transparent';

        const mainPad = innerPad + extraWidth;
        const padCss = isVertical
            ? (mainPad + 'px ' + crossPad + 'px')
            : (crossPad + 'px ' + mainPad + 'px');

        const halfGap = Math.max(0, Math.round(outerGap / 2));
        let marginCss;
        let radiusCss;

        if (isVertical) {
            if (zoneKey === '_leftBox') {
                marginCss = '0px 0px ' + halfGap + 'px 0px';
                radiusCss = '0px 0px ' + radius + 'px ' + radius + 'px';
            } else if (zoneKey === '_rightBox') {
                marginCss = halfGap + 'px 0px 0px 0px';
                radiusCss = radius + 'px ' + radius + 'px 0px 0px';
            } else {
                marginCss = halfGap + 'px 0px';
                radiusCss = radius + 'px';
            }
        } else {
            if (zoneKey === '_leftBox') {
                marginCss = '0px ' + halfGap + 'px 0px 0px';
                radiusCss = '0px ' + radius + 'px ' + radius + 'px 0px';
            } else if (zoneKey === '_rightBox') {
                marginCss = '0px 0px 0px ' + halfGap + 'px';
                radiusCss = radius + 'px 0px 0px ' + radius + 'px';
            } else {
                marginCss = '0px ' + halfGap + 'px';
                radiusCss = radius + 'px';
            }
        }

        const bw = borderWidth + 'px';
        return [
            'background-color: rgba(' + bgRgb.r + ', ' + bgRgb.g + ', ' + bgRgb.b + ', ' + bgOpacity.toFixed(2) + ');',
            'background-gradient-direction: none;',
            'background-image: none;',
            'box-shadow: none;',
            'border-style: solid;',
            'border-top-width: ' + bw + ';',
            'border-right-width: ' + bw + ';',
            'border-bottom-width: ' + bw + ';',
            'border-left-width: ' + bw + ';',
            'border-top-color: ' + borderColorCss + ';',
            'border-right-color: ' + borderColorCss + ';',
            'border-bottom-color: ' + borderColorCss + ';',
            'border-left-color: ' + borderColorCss + ';',
            'border-radius: ' + radiusCss + ';',
            'padding: ' + padCss + ';',
            'margin: ' + marginCss + ';',
            'spacing: ' + spacing + 'px;'
        ].join(' ');
    }

    _computeBackgroundRgb() {
        let rgb = this._parseColor(this.capsuleBgColor, { r: 28, g: 34, b: 42 });

        if (this.autoWallpaperTint && this._activeWallpaperRgb) {
            const strength = this._clamp01((Number(this.wallpaperTintStrength) || 0) / 100);
            rgb = this._mixRgb(rgb, this._activeWallpaperRgb, strength);
        }

        const satFactor = Math.max(0, Math.min(2, (Number(this.capsuleSaturation) || 0) / 100));
        const gray = 0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b;
        let r = gray + (rgb.r - gray) * satFactor;
        let g = gray + (rgb.g - gray) * satFactor;
        let b = gray + (rgb.b - gray) * satFactor;

        const contrastFactor = Math.max(0.5, Math.min(2, (Number(this.capsuleContrast) || 100) / 100));
        r = (r - 128) * contrastFactor + 128;
        g = (g - 128) * contrastFactor + 128;
        b = (b - 128) * contrastFactor + 128;

        const brightnessShift = Math.max(-100, Math.min(100, Number(this.capsuleBrightness) || 0)) * 2.55;
        r += brightnessShift;
        g += brightnessShift;
        b += brightnessShift;

        return {
            r: this._clampByte(Math.round(r)),
            g: this._clampByte(Math.round(g)),
            b: this._clampByte(Math.round(b))
        };
    }

    _getZoneFontSize(zoneKey) {
        let raw = 10.0;
        if (zoneKey === '_leftBox') {
            raw = Number(this.leftZoneFontSize);
        } else if (zoneKey === '_rightBox') {
            raw = Number(this.rightZoneFontSize);
        } else {
            raw = Number(this.centerZoneFontSize);
        }
        if (Number.isNaN(raw)) {
            raw = 10.0;
        }
        const clamped = Math.max(6, Math.min(24, raw));
        return Math.round(clamped * 2) / 2;
    }

    _isFontTargetActor(actor) {
        if (!this._isActorAlive(actor)) {
            return false;
        }
        if (typeof actor.set_style !== 'function' || typeof actor.get_style !== 'function') {
            return false;
        }
        try {
            if (St && St.Label && actor instanceof St.Label) {
                return true;
            }
        } catch (_err) {
            // Продолжаем проверку по классам.
        }
        try {
            if (typeof actor.has_style_class_name === 'function') {
                if (actor.has_style_class_name('applet-label') ||
                    actor.has_style_class_name('panel-text') ||
                    actor.has_style_class_name('window-list-item-label')) {
                    return true;
                }
            }
        } catch (_err) {
            // Безопасный пропуск.
        }
        return false;
    }

    _applyZoneFontSize(rootBox, ptSize, touchedFontActors) {
        const sizeValue = ptSize.toFixed(ptSize % 1 === 0 ? 0 : 1) + 'pt';
        const queue = [{ actor: rootBox, depth: 0 }];
        let visited = 0;

        while (queue.length > 0 && visited < MAX_FONT_NODES) {
            const current = queue.shift();
            const actor = current.actor;
            if (!this._isActorAlive(actor)) {
                continue;
            }
            visited++;

            if (current.depth > 0 && this._isFontTargetActor(actor)) {
                touchedFontActors.add(actor);
                let rec = this._fontRecords.get(actor);
                const currentStyle = actor.get_style() || '';
                if (!rec) {
                    const hadClass = typeof actor.has_style_class_name === 'function' &&
                        actor.has_style_class_name(CLASSES.FONT_TARGET);
                    rec = {
                        originalFontSize: this._extractStyleDeclaration(currentStyle, 'font-size'),
                        addedClass: !hadClass,
                        appliedStyle: ''
                    };
                    this._fontRecords.set(actor, rec);
                }

                try {
                    if (typeof actor.has_style_class_name === 'function' &&
                        !actor.has_style_class_name(CLASSES.FONT_TARGET) &&
                        typeof actor.add_style_class_name === 'function') {
                        actor.add_style_class_name(CLASSES.FONT_TARGET);
                    }
                    const nextStyle = this._mergeFontSizeDeclaration(currentStyle, sizeValue);
                    rec.appliedStyle = nextStyle;
                    if (this._normalizeStyle(currentStyle) !== this._normalizeStyle(nextStyle)) {
                        actor.set_style(nextStyle || null);
                    }
                } catch (_err) {
                    // Безопасно пропускаем временные акторы.
                }
            }

            if (current.depth >= MAX_FONT_DEPTH || typeof actor.get_children !== 'function') {
                continue;
            }

            try {
                const children = actor.get_children();
                if (Array.isArray(children)) {
                    for (const child of children) {
                        if (this._isActorAlive(child)) {
                            queue.push({ actor: child, depth: current.depth + 1 });
                        }
                    }
                }
            } catch (_err) {
                // Безопасный пропуск.
            }
        }
    }

    _extractStyleDeclaration(styleStr, propName) {
        if (!styleStr || typeof styleStr !== 'string') {
            return null;
        }
        const target = propName.toLowerCase();
        const parts = styleStr.split(';');
        for (const part of parts) {
            const idx = part.indexOf(':');
            if (idx === -1) {
                continue;
            }
            const key = part.slice(0, idx).trim().toLowerCase();
            if (key === target) {
                return part.slice(idx + 1).trim();
            }
        }
        return null;
    }

    _mergeFontSizeDeclaration(styleStr, fontSizeValue) {
        const entries = [];
        if (styleStr && typeof styleStr === 'string') {
            const parts = styleStr.split(';');
            for (const part of parts) {
                const idx = part.indexOf(':');
                if (idx === -1) {
                    continue;
                }
                const key = part.slice(0, idx).trim();
                const val = part.slice(idx + 1).trim();
                if (!key || !val) {
                    continue;
                }
                if (key.toLowerCase() === 'font-size') {
                    continue;
                }
                entries.push(key + ': ' + val);
            }
        }
        if (fontSizeValue) {
            entries.push('font-size: ' + fontSizeValue);
        }
        return entries.length > 0 ? entries.join('; ') + ';' : '';
    }

    _normalizeStyle(styleStr) {
        if (!styleStr || typeof styleStr !== 'string') {
            return '';
        }
        return styleStr
            .split(';')
            .map(s => s.trim())
            .filter(Boolean)
            .sort()
            .join(';');
    }

    _parseColor(str, fallback) {
        if (!str || typeof str !== 'string') {
            return fallback;
        }
        const rgbMatch = str.match(/rgba?\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
        if (rgbMatch) {
            return {
                r: this._clampByte(parseInt(rgbMatch[1], 10)),
                g: this._clampByte(parseInt(rgbMatch[2], 10)),
                b: this._clampByte(parseInt(rgbMatch[3], 10))
            };
        }
        const hexMatch = str.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
        if (hexMatch) {
            let hex = hexMatch[1];
            if (hex.length === 3) {
                hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
            }
            return {
                r: parseInt(hex.slice(0, 2), 16),
                g: parseInt(hex.slice(2, 4), 16),
                b: parseInt(hex.slice(4, 6), 16)
            };
        }
        return fallback;
    }

    _mixRgb(base, tint, weight) {
        const w = this._clamp01(weight);
        return {
            r: Math.round(base.r * (1 - w) + tint.r * w),
            g: Math.round(base.g * (1 - w) + tint.g * w),
            b: Math.round(base.b * (1 - w) + tint.b * w)
        };
    }

    _rgbToString(rgb) {
        if (!rgb) {
            return 'none';
        }
        return 'rgb(' + rgb.r + ', ' + rgb.g + ', ' + rgb.b + ')';
    }

    _clamp01(v) {
        if (Number.isNaN(v)) return 0;
        return Math.max(0, Math.min(1, v));
    }

    _clampByte(v) {
        if (Number.isNaN(v)) return 0;
        return Math.max(0, Math.min(255, v));
    }
}

function init(metadata) {
    _extensionInstance = new CapsulePanelsExtension(metadata);
    return _extensionInstance;
}

function enable() {
    if (_extensionInstance) {
        _extensionInstance.enable();
    }
}

function disable() {
    if (_extensionInstance) {
        _extensionInstance.disable();
    }
}