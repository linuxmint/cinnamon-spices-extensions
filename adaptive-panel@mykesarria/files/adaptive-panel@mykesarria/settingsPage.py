#!/usr/bin/python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Adaptive Panel settings pages.

Since 2.7 panel options are stored per Cinnamon panel.  The regular JSON keys
remain as an editor bridge so Cinnamon's native settings widgets can still be
used, while ``panel-profiles-json`` is the runtime source of truth.

Each tab owns its own Gtk.ScrolledWindow and all panel-aware tabs share one
ProfileBridge.  Changing the selected panel therefore updates every tab without
making the panel profiles global again.  The 2.8 header also makes the current
panel explicit and provides safe reset actions.  The Windows page remains global.
"""

import copy
import gettext
import html
import importlib.util
import json
import math
import os
import re
import tempfile
from pathlib import Path

import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk, Gio, GLib

from xapp.GSettingsWidgets import SettingsPage, Text
from bin.JsonSettingsWidgets import *  # Cinnamon's native JSON-backed widgets


def _load_xapp_settings_compat():
    compat_path = Path(__file__).with_name("xappSettingsCompat.py")
    spec = importlib.util.spec_from_file_location(
        "adaptive_panel_xapp_settings_compat", compat_path
    )
    if spec is None or spec.loader is None:
        raise ImportError(f"Unable to load XApp compatibility module: {compat_path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.XAppSettingsCompat


XAppSettingsCompat = _load_xapp_settings_compat()


I18N_DOMAIN = "adaptive-panel@mykesarria"


def _load_translation():
    localedir = Path(GLib.get_user_data_dir()) / "locale"
    return gettext.translation(
        I18N_DOMAIN, localedir=str(localedir), fallback=True
    ).gettext


_ = _load_translation()


def _translate_schema_display_strings(value):
    """Translate display-only strings in the local settings schema copy."""
    if isinstance(value, dict):
        for key in ("title", "description", "tooltip"):
            if isinstance(value.get(key), str):
                value[key] = _(value[key])
        options = value.get("options")
        if isinstance(options, dict):
            value["options"] = {_(label): stored for label, stored in options.items()}
        for child in value.values():
            _translate_schema_display_strings(child)
    elif isinstance(value, list):
        for child in value:
            _translate_schema_display_strings(child)
    return value


_WIDGET_TYPES = {
    "entry": "JSONSettingsEntry",
    "textview": "JSONSettingsTextView",
    "checkbox": "JSONSettingsSwitch",
    "switch": "JSONSettingsSwitch",
    "spinbutton": "JSONSettingsSpinButton",
    "filechooser": "JSONSettingsFileChooser",
    "scale": "JSONSettingsRange",
    "radiogroup": "JSONSettingsComboBox",
    "combobox": "JSONSettingsComboBox",
    "colorchooser": "JSONSettingsColorChooser",
    "fontchooser": "JSONSettingsFontButton",
    "soundfilechooser": "JSONSettingsSoundFileChooser",
    "iconfilechooser": "JSONSettingsIconChooser",
    "datechooser": "JSONSettingsDateChooser",
    "timechooser": "JSONSettingsTimeChooser",
    "keybinding": "JSONSettingsKeybinding",
    "list": "JSONSettingsList",
}

# Hide controls that do not apply to the selected mode without changing the
# persisted profile or runtime policy.
_CONTEXTUAL_VISIBILITY = {
    "touch-tolerance": ("adaptive-trigger", {"touching", "focused"}),
    "app-icon-hover-color": ("app-icon-hover-color-source", {"custom"}),
    "width-percent": ("width-mode", {"percent"}),
    "width-pixels": ("width-mode", {"fixed"}),
    "content-padding": ("width-mode", {"content"}),
    "alignment": ("width-mode", {"percent", "fixed", "content"}),
    "side-margin": ("width-mode", {"percent", "fixed", "content", "full"}),
    "window-indicator-focused-color": (
        "window-indicator-focused-color-source", {"custom"}
    ),
    "window-indicator-open-color": (
        "window-indicator-open-color-source", {"custom"}
    ),
}


_PROFILE_FIELDS = {
    "normal-opacity": "normalOpacity",
    "adaptive-enabled": "adaptiveEnabled",
    "window-opacity": "windowOpacity",
    "adaptive-trigger": "adaptiveTrigger",
    "touch-tolerance": "touchTolerance",
    "transition-duration": "transitionDuration",
    "custom-height-enabled": "customHeightEnabled",
    "panel-height": "panelHeight",
    "custom-width-enabled": "customWidthEnabled",
    "width-mode": "widthMode",
    "width-percent": "widthPercent",
    "width-pixels": "widthPixels",
    "content-padding": "contentPadding",
    "alignment": "alignment",
    "side-margin": "sideMargin",
    "edge-offset-enabled": "edgeOffsetEnabled",
    "edge-margin": "edgeMargin",
    "adaptive-attach-enabled": "adaptiveAttachEnabled",
    "adaptive-full-panel-enabled": "adaptiveFullPanelEnabled",
    "use-custom-color": "useCustomColor",
    "custom-color": "customColor",
    "gradient-enabled": "gradientEnabled",
    "gradient-color": "gradientColor",
    "gradient-direction": "gradientDirection",
    "border-enabled": "borderEnabled",
    "border-color": "borderColor",
    "border-opacity": "borderOpacity",
    "border-width": "borderWidth",
    "border-sides": "borderSides",
    "rounded-corners-enabled": "roundedCornersEnabled",
    "corner-radius": "cornerRadius",
    "style-shadow-enabled": "styleShadowEnabled",
    "shadow-blur": "shadowBlur",
    "shadow-opacity": "shadowOpacity",
    "desktop-applet-color": "desktopAppletColor",
    "desktop-applet-opacity": "desktopAppletOpacity",
    "window-indicators-enabled": "windowIndicatorsEnabled",
    "window-indicator-style": "windowIndicatorStyle",
    "window-indicator-open-style": "windowIndicatorOpenStyle",
    "window-indicator-focused-color-source": "windowIndicatorFocusedColorSource",
    "window-indicator-open-color-source": "windowIndicatorOpenColorSource",
    "window-indicator-focused-color": "windowIndicatorFocusedColor",
    "window-indicator-open-color": "windowIndicatorOpenColor",
    "window-indicator-size": "windowIndicatorSize",
    "window-indicator-length": "windowIndicatorLength",
    "window-indicator-position": "windowIndicatorPosition",
    "window-indicator-offset": "windowIndicatorOffset",
    "window-indicator-background-radius": "windowIndicatorBackgroundRadius",
    "panel-item-background-radius": "panelItemBackgroundRadius",
    "app-icon-hover-highlight-enabled": "appIconHoverHighlightEnabled",
    "app-icon-hover-color": "appIconHoverColor",
    "app-icon-hover-color-source": "appIconHoverColorSource",
    "app-icon-hover-opacity": "appIconHoverOpacity",
    "desktop-applet-hover-enabled": "desktopAppletHoverEnabled",
    "desktop-applet-hover-color": "desktopAppletHoverColor",
    "desktop-applet-hover-opacity": "desktopAppletHoverOpacity",
    "window-indicator-focused-opacity": "windowIndicatorFocusedOpacity",
    "window-indicator-open-opacity": "windowIndicatorOpenOpacity",
    "window-indicator-focused-background-opacity": "windowIndicatorFocusedBackgroundOpacity",
    "window-indicator-open-background-opacity": "windowIndicatorOpenBackgroundOpacity",
    "app-icon-hover-animation-enabled": "appIconHoverAnimationEnabled",
    "app-icon-hover-animation-background-enabled": "appIconHoverAnimationBackgroundEnabled",
    "app-icon-hover-animation-type": "appIconHoverAnimationType",
    "app-icon-hover-animation-travel": "appIconHoverAnimationTravel",
    "overlap-control-enabled": "overlapControlEnabled",
    "allow-window-overlap": "allowWindowOverlap",
}

# One bridge/connection per handler; Cinnamon's settings process owns its lifetime.
_BRIDGES = {}

# Presets only change appearance. Panel identity, height, shortcuts and window
# behavior remain under their existing owners; native export saves the result.
_VISUAL_PRESETS = {
    "system": {},
    "discreet": {"normalOpacity": 85, "windowOpacity": 95,
                 "useCustomColor": False, "roundedCornersEnabled": True,
                 "cornerRadius": 8, "styleShadowEnabled": False,
                 "windowIndicatorsEnabled": True, "windowIndicatorStyle": "solid",
                 "windowIndicatorOpenStyle": "dots"},
    "dock": {"normalOpacity": 80, "windowOpacity": 95,
             "customWidthEnabled": True, "widthMode": "content", "contentPadding": 16,
             "alignment": "center", "edgeOffsetEnabled": True, "edgeMargin": 8,
             "roundedCornersEnabled": True, "cornerRadius": 14,
             "styleShadowEnabled": True, "windowIndicatorsEnabled": True,
             "appIconHoverAnimationEnabled": True, "appIconHoverAnimationType": "plank"},
    "colorful": {"windowIndicatorsEnabled": True,
                 "windowIndicatorFocusedColorSource": "icon",
                 "windowIndicatorOpenColorSource": "icon",
                 "windowIndicatorFocusedBackgroundOpacity": 45,
                 "windowIndicatorOpenBackgroundOpacity": 25,
                 "windowIndicatorBackgroundRadius": 8},
}


# Cinnamon's own per-zone colour icon size (org.cinnamon panel-zone-icon-sizes).
# Adaptive Panel edits that native value in place: there is no profile copy, so
# changes made here appear in Cinnamon's Panel settings and vice versa. Cinnamon
# accepts any positive size up to the panel thickness; its own editor only lists
# 16-48 px, which is too small for panels thicker than Cinnamon's 60 px limit.
ZONE_ICON_SIZES_KEY = "panel-zone-icon-sizes"
ZONE_ICON_ZONES = ("left", "center", "right")
ZONE_ICON_AUTO = 0      # Cinnamon: best standard size that fits the panel
ZONE_ICON_PANEL = -1    # Cinnamon: icon as large as the panel thickness
ZONE_ICON_MIN = 16
ZONE_ICON_MAX = 128


def _zone_icon_value(value):
    """Normalize one native zone value; None when Cinnamon would use its default."""
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return None
    value = int(value)
    if value == ZONE_ICON_PANEL or value == ZONE_ICON_AUTO:
        return value
    return value if value > 0 else None


def _zone_icon_document(raw):
    """Parse the native JSON list; raise ValueError when it cannot be edited safely."""
    data = json.loads(raw) if raw else []
    if not isinstance(data, list):
        raise ValueError("panel-zone-icon-sizes is not a list")
    return data


def _zone_icon_matches(entry, panel_id):
    return isinstance(entry, dict) and str(entry.get("panelId")) == str(panel_id)


def zone_icon_sizes(raw, panel_id):
    """Return {zone: value-or-None} for one panel from the native JSON."""
    for entry in _zone_icon_document(raw):
        if _zone_icon_matches(entry, panel_id):
            return {zone: _zone_icon_value(entry.get(zone)) for zone in ZONE_ICON_ZONES}
    return {zone: None for zone in ZONE_ICON_ZONES}


def with_zone_icon_size(raw, panel_id, zone, value):
    """Return the native JSON with one zone changed, preserving every other entry/field."""
    if zone not in ZONE_ICON_ZONES:
        raise ValueError(f"unknown panel zone: {zone}")
    if value not in (ZONE_ICON_AUTO, ZONE_ICON_PANEL):
        value = int(max(ZONE_ICON_MIN, min(ZONE_ICON_MAX, int(value))))
    data = _zone_icon_document(raw)
    for entry in data:
        if _zone_icon_matches(entry, panel_id):
            entry[zone] = value
            break
    else:
        panel_key = int(panel_id) if str(panel_id).isdigit() else panel_id
        entry = {"panelId": panel_key}
        entry.update({name: ZONE_ICON_AUTO for name in ZONE_ICON_ZONES})
        entry[zone] = value
        data.append(entry)
    return json.dumps(data, separators=(",", ":"))


def native_panel_thickness(entries, panel_id):
    """Logical thickness from org.cinnamon panels-height, or None when unknown."""
    for entry in entries or []:
        parts = str(entry).split(":")
        if len(parts) == 2 and parts[0] == str(panel_id):
            try:
                value = int(float(parts[1]))
            except ValueError:
                return None
            return value if value > 0 else None
    return None


def _panel_sort_key(panel_id):
    try:
        return (0, int(panel_id))
    except (TypeError, ValueError):
        return (1, str(panel_id))


def _protect_settings_writes(settings):
    if getattr(settings, "_adaptive_panel_atomic_writes", False) or not getattr(settings, "file_obj", None):
        return

    dirty = {}
    original_set_value = settings.set_value
    editor_panel_id = None
    settings._adaptive_panel_dirty_keys = dirty

    def set_value(key, value):
        nonlocal editor_panel_id
        bridge = getattr(settings, "_adaptive_panel_bridge", None)
        previous_editor_panel = editor_panel_id
        if bridge is not None and key in _PROFILE_FIELDS:
            editor_panel_id = bridge.selected_id()
        if settings.get_value(key) != value:
            dirty.setdefault(key, copy.deepcopy(settings.get_value(key)))
        try:
            return original_set_value(key, value)
        except Exception as error:
            reporter = getattr(settings, "_adaptive_panel_report_error", None)
            if reporter is None or (bridge and (bridge.loading_editor or bridge.saving_profiles)):
                raise
            reporter(error)
        finally:
            editor_panel_id = previous_editor_panel

    def read_saved():
        loaded, contents, etag = settings.file_obj.load_contents(None)
        if not loaded:
            raise OSError("Could not read the settings file")
        return contents, etag

    def save_settings():
        paused = False
        try:
            contents, etag = read_saved()
            current = json.loads(contents.decode("utf-8"))
            merged = copy.deepcopy(current)
            profile_key = "panel-profiles-json"
            if editor_panel_id is not None and ("selected-panel-id" in dirty or dirty.keys() & _PROFILE_FIELDS.keys()):
                if str(current["selected-panel-id"]["value"]) != editor_panel_id:
                    raise ValueError("The selected panel changed in another editor; reload before editing")
            if profile_key in dirty and current[profile_key]["value"] != dirty[profile_key]:
                raise ValueError("Panel profiles changed while saving; retry the edit")
            for key in dirty:
                if key != "native-panel-heights-json":
                    merged[key]["value"] = copy.deepcopy(settings.settings[key]["value"])
            raw = json.dumps(merged, indent=4, ensure_ascii=False).encode("utf-8")
            settings.pause_monitor()
            paused = True
            # Rapid replacements can reuse an etag, so compare the bytes as well.
            if read_saved()[0] != contents:
                raise ValueError("Settings changed before commit; retry the edit")
            stream = settings.file_obj.replace(etag, False, Gio.FileCreateFlags.NONE, None)
            try:
                if not stream.write_all(raw, None)[0]:
                    raise OSError("Could not write the settings file")
            except Exception:
                # Only a cancelled close keeps the saved file: replace_contents() swaps in the partial copy when the disk is full.
                cancelled = Gio.Cancellable()
                cancelled.cancel()
                try:
                    stream.close(cancelled)
                except Exception:
                    pass
                raise
            stream.close(None)
            settings.settings = merged
        except Exception:
            try:
                settings.settings = settings.get_settings()
            except Exception:
                for key, value in dirty.items():
                    settings.settings[key]["value"] = value
            pending = list(dirty)
            dirty.clear()
            previous_bulk = getattr(settings, "_adaptive_panel_bulk_settings", False)
            settings._adaptive_panel_bulk_settings = True
            try:
                for key in pending:
                    for info in getattr(settings, "bindings", {}).get(key, []):
                        settings.set_object_value(info, settings.get_value(key))
            finally:
                settings._adaptive_panel_bulk_settings = previous_bulk
            raise
        finally:
            dirty.clear()
            if paused:
                settings.resume_monitor()

    def write_editor_values(values, selected_base):
        nonlocal editor_panel_id
        previous_editor_panel = editor_panel_id
        editor_panel_id = selected_base
        try:
            for key, value in values.items():
                if settings.get_value(key) != value:
                    dirty[key] = copy.deepcopy(settings.get_value(key))
                    settings.settings[key]["value"] = value
            if dirty:
                settings.save_settings()
                notifier = getattr(settings, "notify_callback", None)
                if notifier:
                    notifier(settings, "", "")
        finally:
            editor_panel_id = previous_editor_panel

    settings.set_value = set_value
    settings.save_settings = save_settings
    settings._adaptive_panel_write_editor_values = write_editor_values
    settings._adaptive_panel_atomic_writes = True


class ProfileBridge:
    VERSION = 2

    def __init__(self, settings, schema):
        _protect_settings_writes(settings)
        self.settings = settings
        self.schema = schema
        self.loading_editor = False
        self.saving_profiles = False
        self.invalid_profiles = False
        self.write_error = False
        settings._adaptive_panel_bridge = self
        self.callbacks = []
        self._timed_widgets = set()
        self.cinnamon = Gio.Settings.new("org.cinnamon")
        self._cinnamon_signal = self.cinnamon.connect(
            "changed::panels-enabled", self._on_panels_enabled_changed
        )
        self._monitor_bus = None
        self._monitor_signal = None
        self._monitor_indices_cached = False
        self._monitor_indices_cache = None
        try:
            self._monitor_bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
            self._monitor_signal = self._monitor_bus.signal_subscribe(
                "org.cinnamon.Muffin.DisplayConfig", "org.cinnamon.Muffin.DisplayConfig",
                "MonitorsChanged", "/org/cinnamon/Muffin/DisplayConfig",
                None, Gio.DBusSignalFlags.NONE, self._on_panels_enabled_changed
            )
        except Exception:
            self._monitor_bus = None
            self._monitor_signal = None

        self.settings.listen("panel-profiles-json", self._on_profiles_changed)
        self.settings.listen("selected-panel-id", self._on_selected_changed)
        for key in _PROFILE_FIELDS:
            self.settings.listen(key, self._on_editor_changed)

        self.doc = {"version": self.VERSION, "profiles": {}}
        # xlet-settings creates its D-Bus proxy only after constructing all pages.
        # Initial editor/migration writes still use the native backend and file
        # monitor, but must not call its not-yet-ready runtime notifier.
        notifier = self.settings.notify_callback
        self.settings.notify_callback = None
        try:
            self._on_profiles_changed("panel-profiles-json", self.settings.get_value("panel-profiles-json"))
        finally:
            self.settings.notify_callback = notifier

    def subscribe(self, callback):
        self.callbacks.append(callback)
        callback()

    def unsubscribe(self, callback):
        try:
            self.callbacks.remove(callback)
        except ValueError:
            pass

    def _notify(self):
        for callback in list(self.callbacks):
            try:
                callback()
            except Exception:
                pass

    def _defaults(self):
        return {
            profile_key: copy.deepcopy(self.schema[setting_key].get("default"))
            for setting_key, profile_key in _PROFILE_FIELDS.items()
        }

    def _editor_values(self):
        return {
            profile_key: copy.deepcopy(self.settings.get_value(setting_key))
            for setting_key, profile_key in _PROFILE_FIELDS.items()
        }

    @staticmethod
    def _number(value):
        if isinstance(value, bool) or not isinstance(value, (int, float, str)):
            return float("nan")
        if isinstance(value, str) and not re.fullmatch(r"[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?", value.strip()):
            return float("nan")
        try:
            return float(value)
        except (ValueError, OverflowError):
            return float("nan")

    @staticmethod
    def _reject_json_constant(value):
        # The Cinnamon runtime's JSON.parse rejects these Python extensions.
        raise ValueError(f"Invalid JSON number: {value}")

    def _parse_document(self, raw):
        if not isinstance(raw, str):
            raise ValueError("Invalid panel profiles document")
        data = json.loads(raw, parse_constant=self._reject_json_constant) if raw.strip() else {"profiles": {}}
        profiles = data.get("profiles") if isinstance(data, dict) else None
        if not isinstance(profiles, dict):
            raise ValueError("Invalid panel profiles document")
        version = data.get("version", 1)
        if isinstance(version, bool) or version not in (1, self.VERSION):
            raise ValueError("Unsupported panel profiles version")
        normalized = {}
        defaults = self._defaults()
        for panel_id, source in profiles.items():
            if not isinstance(source, dict):
                raise ValueError("Invalid panel profile")
            if "values" in source and not isinstance(source["values"], dict):
                raise ValueError("Invalid panel profile values")
            values = source.get("values", {})
            merged = copy.deepcopy(defaults)
            for key in merged:
                if key in values:
                    merged[key] = copy.deepcopy(values[key])
            if values.get("windowIndicatorOpenStyle") not in self.schema["window-indicator-open-style"]["options"].values():
                merged["windowIndicatorOpenStyle"] = merged["windowIndicatorStyle"]
            if not isinstance(values.get("appIconHoverAnimationEnabled"), bool) and "windowIndicatorHoverAnimation" in values:
                merged["appIconHoverAnimationEnabled"] = values["windowIndicatorHoverAnimation"] in ("zoom", "bounce")
            for setting_key, profile_key in _PROFILE_FIELDS.items():
                spec = self.schema[setting_key]
                value = merged[profile_key]
                if spec["type"] == "switch":
                    merged[profile_key] = value if isinstance(value, bool) else defaults[profile_key]
                elif "min" in spec:
                    number = self._number(value)
                    merged[profile_key] = max(spec["min"], min(spec["max"], number)) if -float("inf") < number < float("inf") else defaults[profile_key]
                elif "options" in spec and (not isinstance(value, str) or value not in spec["options"].values()):
                    merged[profile_key] = defaults[profile_key]
                elif isinstance(defaults[profile_key], str) and not isinstance(value, str):
                    merged[profile_key] = defaults[profile_key]
            position = source.get("lastPosition")
            if position not in ("top", "bottom", "left", "right"):
                position = None
            monitor = self._number(source.get("lastMonitor"))
            monitor = int(monitor) if math.isfinite(monitor) and 0 <= monitor <= 9007199254740991 and monitor.is_integer() else None
            normalized[str(panel_id)] = {
                "enabled": source.get("enabled") is True,
                "lastMonitor": monitor,
                "lastPosition": position,
                "values": merged,
            }
        return {"version": self.VERSION, "profiles": normalized}

    def _save(self):
        if self.invalid_profiles:
            return
        base = getattr(self, "_saved_doc", None)
        if base is None:
            base = self._parse_document(self.settings.get_value("panel-profiles-json"))
        last_good = copy.deepcopy(base)
        try:
            current_raw = self.settings.get_settings()["panel-profiles-json"]["value"]
            self._parse_document(current_raw)
            edited = self._parse_document(json.dumps(self.doc))
            merged = json.loads(current_raw) if current_raw.strip() else {"version": self.VERSION, "profiles": {}}
            changed = False
            empty = {"enabled": False, "lastMonitor": None, "lastPosition": None, "values": self._defaults()}
            for panel_id in set(base["profiles"]) | set(edited["profiles"]):
                previous = base["profiles"].get(panel_id)
                after = edited["profiles"].get(panel_id)
                if after is None:
                    if previous is not None and panel_id in merged["profiles"]:
                        del merged["profiles"][panel_id]
                        changed = True
                    continue
                target = merged["profiles"].get(panel_id)
                if target is None:
                    # A concurrent deletion wins over stale edits to an existing profile.
                    if previous is None:
                        merged["profiles"][panel_id] = copy.deepcopy(after)
                        changed = True
                    continue
                previous = previous or empty
                for key in ("enabled", "lastMonitor", "lastPosition"):
                    if after[key] != previous[key]:
                        target[key] = copy.deepcopy(after[key])
                        changed = True
                for key in self._defaults():
                    if after["values"][key] != previous["values"][key]:
                        target.setdefault("values", {})[key] = copy.deepcopy(after["values"][key])
                        changed = True
            if changed:
                merged["version"] = self.VERSION
            raw = json.dumps(merged, ensure_ascii=False, allow_nan=False, separators=(",", ":")) if changed else current_raw
            self.saving_profiles = True
            self.settings.settings["panel-profiles-json"]["value"] = current_raw
            self.settings.set_value("panel-profiles-json", raw)
            self.doc = self._parse_document(self.settings.get_value("panel-profiles-json"))
            self._saved_doc = copy.deepcopy(self.doc)
        except Exception:
            try:
                refreshed = self.settings.get_settings()["panel-profiles-json"]["value"]
                self.settings.settings["panel-profiles-json"]["value"] = refreshed
                self.doc = self._parse_document(refreshed)
            except Exception:
                self.doc = last_good
                self.invalid_profiles = True
            self._saved_doc = copy.deepcopy(self.doc)
            raise
        finally:
            self.saving_profiles = False

    def _monitor_indices(self):
        if self._monitor_indices_cached:
            return self._monitor_indices_cache
        try:
            bus = getattr(self, "_monitor_bus", None) or Gio.bus_get_sync(Gio.BusType.SESSION, None)
            indices = bus.call_sync(
                "org.Cinnamon", "/org/Cinnamon", "org.Cinnamon", "GetMonitors",
                None, None, Gio.DBusCallFlags.NONE, 250, None
            ).unpack()[0]
            if not indices or any(type(index) is not int or index < 0 for index in indices) or len(set(indices)) != len(indices):
                result = None
            else:
                result = {xinerama: logical for logical, xinerama in enumerate(indices)}
        except Exception:
            result = None
        if getattr(self, "_monitor_signal", None):
            self._monitor_indices_cache = result
            self._monitor_indices_cached = True
        return result

    def _discover_panels(self):
        panels = []
        indices = self._monitor_indices()
        try:
            entries = self.cinnamon.get_strv("panels-enabled")
        except Exception:
            entries = []
        for entry in entries:
            parts = str(entry).split(":", 2)
            if len(parts) != 3:
                continue
            panel_id, monitor_text, position = parts
            if position not in ("top", "bottom", "left", "right"):
                continue
            try:
                monitor = int(monitor_text)
            except ValueError:
                continue
            panels.append({
                "id": str(panel_id),
                "monitor": indices.get(monitor) if indices is not None else monitor,
                "position": position,
                "present": indices is None or monitor in indices,
                "resolved": indices is not None and monitor in indices,
            })
        panels.sort(key=lambda panel: _panel_sort_key(panel["id"]))
        return panels

    def _ensure_profiles(self, migrate=False, preserve_pending=False):
        if self.invalid_profiles:
            return
        discovered = self._discover_panels()
        profiles = self.doc["profiles"]
        changed = False
        migrate_legacy = not profiles
        legacy_values = self._editor_values()
        defaults = self._defaults()
        try:
            target_mode = self.settings.get_value("target-mode")
        except Exception:
            target_mode = "main"
        main_id = next((panel["id"] for panel in discovered if panel["present"]), None)

        for panel in discovered:
            panel_id = panel["id"]
            if panel_id not in profiles:
                enabled = bool(migrate_legacy and panel["present"] and (target_mode == "all" or panel_id == main_id))
                profiles[panel_id] = {
                    "enabled": enabled,
                    "lastMonitor": panel["monitor"] if panel["resolved"] else None,
                    "lastPosition": panel["position"],
                    "values": copy.deepcopy(legacy_values if enabled else defaults),
                }
                changed = True
            else:
                profile = profiles[panel_id]
                # Existing placement metadata belongs to the runtime; public
                # monitor discovery refreshes labels without rewriting it.
                if profile.get("lastPosition") != panel["position"]:
                    profile["lastPosition"] = panel["position"]
                    changed = True

        selected = str(self.settings.get_value("selected-panel-id") or "")
        if selected not in profiles:
            preferred = next((p["id"] for p in discovered if p["present"] and profiles.get(p["id"], {}).get("enabled")), None)
            selected = preferred or next((p["id"] for p in discovered if p["present"]), None)
            if selected is None and profiles:
                selected = sorted(profiles, key=_panel_sort_key)[0]
            if selected is not None:
                self.settings.set_value("selected-panel-id", str(selected))

        if changed or migrate_legacy:
            self._save()

        self._load_selected_into_editor(preserve_pending=preserve_pending)
        self._notify()

    def entries(self):
        discovered = {panel["id"]: panel for panel in self._discover_panels()}
        entries = []
        for panel_id in sorted(set(discovered) | set(self.doc["profiles"]), key=_panel_sort_key):
            panel = discovered.get(panel_id)
            profile = self.doc["profiles"].get(panel_id, {})
            if panel and panel["present"]:
                monitor = panel["monitor"] if panel["resolved"] else profile.get("lastMonitor")
                if not isinstance(monitor, int):
                    monitor = panel["monitor"]
                position = {
                    "top": _("Top"), "bottom": _("Bottom"),
                    "left": _("Left"), "right": _("Right"),
                }.get(panel["position"], panel["position"])
                label = _("Panel %s · %s · Monitor %d") % (
                    panel_id, position, monitor + 1
                )
                entries.append((panel_id, label, True))
            else:
                position = profile.get("lastPosition")
                monitor = profile.get("lastMonitor")
                details = []
                if position in ("top", "bottom", "left", "right"):
                    details.append({
                        "top": _("Top"), "bottom": _("Bottom"),
                        "left": _("Left"), "right": _("Right"),
                    }[position])
                if isinstance(monitor, int):
                    details.append(_("Monitor %d") % (monitor + 1))
                suffix = (" · " + " · ".join(details)) if details else ""
                entries.append((panel_id, _("Panel %s%s · not found") % (panel_id, suffix), False))
        return entries

    def selected_id(self):
        selected = getattr(self, "_editor_panel_id", None)
        if selected is None:
            selected = str(self.settings.get_value("selected-panel-id") or "")
        return selected if selected in self.doc["profiles"] else None

    def selected_profile(self):
        selected = self.selected_id()
        return self.doc["profiles"].get(selected) if selected else None

    def select(self, panel_id):
        panel_id = str(panel_id)
        if panel_id not in self.doc["profiles"]:
            return
        if self.selected_id() != panel_id and (not self._flush_pending_edits() or getattr(self, "write_error", False)):
            return
        if getattr(self.settings, "_adaptive_panel_write_editor_values", None):
            self._load_selected_into_editor(panel_id=panel_id)
            self._notify()
        elif self.settings.get_value("selected-panel-id") != panel_id:
            self.settings.set_value("selected-panel-id", panel_id)
        else:
            self._load_selected_into_editor()
            self._notify()

    def attach_editor_window(self, window):
        if getattr(self, "_editor_window", None) is window:
            return
        self._editor_window = window
        window.connect("set-focus", self._remember_editor_focus)
        window.connect("delete-event", self._flush_on_close)
        window.connect("destroy", self._flush_on_close)
        self._remember_editor_focus(window, window.get_focus())

    def _remember_editor_focus(self, window, focus):
        # GTK clears focus before destroy, while the numeric controls are still alive.
        if focus is not None:
            self._focused_spin = focus if isinstance(focus, Gtk.SpinButton) else None

    def _flush_on_close(self, window, event=None):
        try:
            self._flush_pending_edits()
        except Exception as error:
            self._report_editor_error(error)
        if event is None:
            self._editor_window = self._focused_spin = None
        return False

    @staticmethod
    def _cancel_timed_edit(widget):
        if widget.timer:
            GLib.source_remove(widget.timer)
            widget.timer = None

    def _discard_pending_edits(self, keys):
        for widget in getattr(self, "_timed_widgets", ()):
            if widget.key in keys:
                spin = getattr(widget, "content_widget", None)
                if isinstance(spin, Gtk.SpinButton):
                    # Refresh even when the adjustment is unchanged but its text was edited.
                    spin.set_value(spin.get_value())
                self._cancel_timed_edit(widget)

    def _flush_pending_edits(self):
        spin = getattr(self, "_focused_spin", None)
        if spin is not None and not getattr(self, "write_error", False):
            typed = spin.get_text()
            # GTK can display a rounded value without changing the stored number.
            spin.set_value(spin.get_value())
            if typed != spin.get_text():
                spin.set_text(typed)
                spin.update()
        # Snapshot every edit before the first notification refreshes other controls.
        pending = []
        for widget in getattr(self, "_timed_widgets", ()):
            if not widget.timer or (self.invalid_profiles and widget.key in _PROFILE_FIELDS):
                continue
            target = getattr(widget, "bind_object", None) or widget.content_widget
            value = target.get_property(widget.bind_prop)
            if getattr(widget, "map_set", None) is not None:
                value = widget.map_set(value)
            if value != self.settings.get_value(widget.key):
                pending.append((widget.key, value))
            self._cancel_timed_edit(widget)
        if pending and getattr(self, "write_error", False):
            return False
        for key, value in pending:
            self.settings.set_value(key, value)
            if getattr(self, "write_error", False):
                return False
        return True

    def set_enabled(self, enabled):
        profile = self.selected_profile()
        if profile is None or profile.get("enabled") == bool(enabled):
            return
        profile["enabled"] = bool(enabled)
        self._save()
        self._notify()

    def copy_from(self, source_id):
        selected = self.selected_id()
        source_id = str(source_id)
        if not selected or source_id not in self.doc["profiles"] or selected == source_id:
            return False
        destination = self.doc["profiles"][selected]
        source = self.doc["profiles"][source_id]
        destination["values"] = copy.deepcopy(source["values"])
        # Activation and panel identity deliberately remain independent.
        self._save()
        self._reload_reset_profiles()
        return True

    def _preset_values(self, name):
        # Start with defaults for the fields owned by presets so switching
        # from Dock to Discreet does not retain floating geometry.
        defaults = self._defaults()
        owned = {key for values in _VISUAL_PRESETS.values() for key in values}
        return {**{key: copy.deepcopy(defaults[key]) for key in owned}, **_VISUAL_PRESETS[name]}

    def preset_discards_edits(self, name):
        """Whether a preset would replace values that no preset can bring back."""
        profile = self.selected_profile()
        if profile is None or name == "system" or name not in _VISUAL_PRESETS:
            return False
        values = profile["values"]
        return not any(all(values.get(key) == value for key, value in self._preset_values(preset).items())
                       for preset in _VISUAL_PRESETS)

    def copy_discards_edits(self, source_id):
        profile = self.selected_profile()
        source = self.doc["profiles"].get(str(source_id))
        return bool(profile and source) and profile["values"] not in (source["values"], self._defaults())

    def apply_preset(self, name):
        profile = self.selected_profile()
        if profile is None or name not in _VISUAL_PRESETS:
            return False
        profile["enabled"] = name != "system"
        if name != "system":
            profile["values"].update(self._preset_values(name))
        self._save()
        self._reload_reset_profiles()
        return True

    def reset_selected(self):
        profile = self.selected_profile()
        if profile is None:
            return False
        profile["enabled"] = False
        profile["values"] = self._defaults()
        self._save()
        self._reload_reset_profiles()
        return True

    def reset_all(self):
        if not self.doc.get("profiles"):
            return False
        defaults = self._defaults()
        changed = False
        for profile in self.doc["profiles"].values():
            if profile.get("enabled") or profile.get("values") != defaults:
                changed = True
            profile["enabled"] = False
            profile["values"] = copy.deepcopy(defaults)
        if changed:
            self._save()
        self._reload_reset_profiles()
        return changed

    def _reload_reset_profiles(self):
        try:
            self._load_selected_into_editor()
            self._notify()
        finally:
            self._discard_pending_edits(_PROFILE_FIELDS)

    def selected_descriptor(self):
        if self.invalid_profiles:
            return (_("Invalid panel profiles"), _("Import a valid settings file to recover your panel profiles."), False)
        if getattr(self, "write_error", False):
            return (_("Settings need to be reloaded"), _("Close and reopen this window to reload the current settings."), False)
        selected = self.selected_id()
        if selected is None:
            return (_("No panel selected"), _("Select or create a panel in Cinnamon."), False)
        profile = self.selected_profile() or {}
        for panel_id, label, present in self.entries():
            if panel_id == selected:
                status = _("Customization enabled") if profile.get("enabled") else _("Native Cinnamon control")
                if not present:
                    status = _("%s · panel not found") % status
                return (_("Editing %s") % label, status, present)
        return (_("Editing Panel %s") % selected, _("Saved profile"), False)

    def _load_selected_into_editor(self, preserve_pending=False, panel_id=None):
        selected_base = str(self.settings.get_value("selected-panel-id") or "")
        selected = selected_base if panel_id is None else panel_id
        changed_panel = self.selected_id() != selected
        if changed_panel:
            self._discard_pending_edits(_PROFILE_FIELDS)
        profile = self.doc["profiles"].get(selected)
        if profile is None:
            self._editor_panel_id = selected
            return
        pending = {widget.key for widget in getattr(self, "_timed_widgets", ())
                   if preserve_pending and not changed_panel and widget.timer}
        values = profile.get("values", {})
        self.loading_editor = True
        try:
            editor_values = {setting_key: copy.deepcopy(values[profile_key])
                             for setting_key, profile_key in _PROFILE_FIELDS.items()
                             if profile_key in values and setting_key not in pending}
            write_batch = getattr(self.settings, "_adaptive_panel_write_editor_values", None)
            if write_batch:
                if selected != selected_base:
                    editor_values["selected-panel-id"] = selected
                changed = {key for key, value in editor_values.items() if self.settings.get_value(key) != value}
                write_batch(editor_values, selected_base)
                self._editor_panel_id = selected
                for key in editor_values:
                    if key in changed or getattr(self, "_timed_widgets", ()):
                        self.settings.do_key_update(key)
            else:
                self._editor_panel_id = selected
                for key, value in editor_values.items():
                    if self.settings.get_value(key) != value:
                        self.settings.set_value(key, value)
                    elif getattr(self, "_timed_widgets", ()):
                        self.settings.do_key_update(key)
        finally:
            self.loading_editor = False
            if changed_panel:
                self._discard_pending_edits(_PROFILE_FIELDS)

    def _on_editor_changed(self, key, value):
        if self.loading_editor or self.invalid_profiles or (getattr(self, "write_error", False) and getattr(self.settings, "_adaptive_panel_report_error", None)) or getattr(self.settings, "_adaptive_panel_bulk_settings", False):
            return
        profile = self.selected_profile()
        if profile is None or key not in _PROFILE_FIELDS:
            return
        profile_key = _PROFILE_FIELDS[key]
        if profile["values"].get(profile_key) == value:
            return
        profile["values"][profile_key] = copy.deepcopy(value)
        try:
            self._save()
        except Exception as error:
            self._report_editor_error(error)
            return
        self._notify()

    def _report_editor_error(self, error):
        self.write_error = True
        self._notify()
        reporter = getattr(self.settings, "_adaptive_panel_report_error", None)
        if reporter is None:
            raise error
        reporter(error)

    def _on_profiles_changed(self, key, value):
        if self.saving_profiles:
            return
        try:
            self.doc = self._parse_document(value)
            self._saved_doc = copy.deepcopy(self.doc)
            self.invalid_profiles = False
        except (ValueError, TypeError) as error:
            self.invalid_profiles = True
            print("Adaptive Panel: preserving profiles:", error)
            self._notify()
            return
        if getattr(self, "write_error", False) and getattr(self.settings, "_adaptive_panel_report_error", None):
            self._notify()
            return
        try:
            self._ensure_profiles(migrate=False)
        except Exception as error:
            self._report_editor_error(error)

    def _on_selected_changed(self, key, value):
        if getattr(self, "loading_editor", False):
            return
        try:
            if not getattr(self, "write_error", False):
                self._load_selected_into_editor()
            self._notify()
        except Exception as error:
            self._report_editor_error(error)

    def _on_panels_enabled_changed(self, *args):
        # New panels start native/disabled; removed panel profiles remain saved.
        self._monitor_indices_cached = False
        self._monitor_indices_cache = None
        try:
            if getattr(self, "write_error", False):
                self._notify()
            else:
                self._ensure_profiles(migrate=False, preserve_pending=True)
        except Exception as error:
            self._report_editor_error(error)


def _bridge_for(settings, schema):
    key = id(settings)
    bridge = _BRIDGES.get(key)
    if bridge is None:
        bridge = ProfileBridge(settings, schema)
        _BRIDGES[key] = bridge
    return bridge


def _protect_local_settings(settings, parse_profiles, on_import_error=None, on_settings_error=None, on_export_error=None):
    """Keep Cinnamon's local restoration journal out of portable settings."""
    if getattr(settings, "_adaptive_panel_local_settings", False):
        return
    local_key = "native-panel-heights-json"

    def flush_pending_edits():
        bridge = getattr(settings, "_adaptive_panel_bridge", None)
        try:
            return bridge is None or bridge._flush_pending_edits()
        except Exception as error:
            if on_settings_error is None:
                raise
            on_settings_error(error)
            return False

    def apply_values(values, profile_base=None):
        previous = copy.deepcopy(settings.settings)
        current = settings.get_settings()
        if profile_base is not None and current["panel-profiles-json"]["value"] != profile_base:
            raise ValueError("Panel profiles changed while importing; retry the import")
        dirty = getattr(settings, "_adaptive_panel_dirty_keys", None)
        for key, value in values.items():
            settings.settings[key]["value"] = copy.deepcopy(value)
        if dirty is not None:
            dirty.update({key: copy.deepcopy(current[key]["value"]) for key in values})
        try:
            settings.save_settings()
        except Exception:
            if dirty is None:
                settings.settings = previous
            raise
        notifier = settings.notify_callback
        settings.notify_callback = None
        settings._adaptive_panel_bulk_settings = True
        try:
            ordered = (["panel-profiles-json"] if "panel-profiles-json" in values else []) + [key for key in values if key != "panel-profiles-json"]
            for key in ordered:
                settings.do_key_update(key)
        finally:
            settings._adaptive_panel_bulk_settings = False
            settings.notify_callback = notifier
            bridge = getattr(settings, "_adaptive_panel_bridge", None)
            if bridge is not None:
                # Updating GTK bindings can queue new writes even during a refresh.
                keys = values.keys()
                if "panel-profiles-json" in values or "selected-panel-id" in values:
                    keys = keys | _PROFILE_FIELDS.keys()
                bridge._discard_pending_edits(keys)
        if notifier:
            notifier(settings, "", "")

    def save_to_file(filepath):
        if not flush_pending_edits():
            return
        try:
            destination = Path(filepath)
            active_file = getattr(settings, "filepath", None)
            if active_file and destination.exists() and destination.samefile(active_file):
                raise ValueError("Cannot export over the active settings file")
            portable = {key: item for key, item in settings.get_settings().items() if key != local_key}
            destination = destination.resolve()
            temporary = None
            try:
                with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=destination.parent, delete=False) as handle:
                    temporary = Path(handle.name)
                    json.dump(portable, handle, indent=4)
                    handle.flush()
                    os.fsync(handle.fileno())
                temporary.replace(destination)
            finally:
                if temporary is not None:
                    temporary.unlink(missing_ok=True)
        except Exception as error:
            reporter = on_export_error or on_settings_error
            if reporter is None:
                raise
            reporter(error)

    def load_from_file(filepath):
        try:
            imported = json.loads(Path(filepath).read_text(encoding="utf-8"))
            if not isinstance(imported, dict):
                raise ValueError("Invalid settings document")
            if not any(key != local_key and key in settings.settings and "value" in settings.settings[key]
                       for key in imported):
                raise ValueError("No recognized portable settings")
            for key, item in imported.items():
                if key == local_key or key not in settings.settings:
                    continue
                spec = settings.settings[key]
                if "value" not in spec:
                    continue
                if not isinstance(item, dict) or "value" not in item:
                    raise ValueError(f"Invalid setting: {key}")
                value = item["value"]
                if isinstance(spec["default"], bool):
                    valid = isinstance(value, bool)
                elif "min" in spec:
                    try:
                        valid = not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(value) and spec["min"] <= value <= spec["max"]
                    except OverflowError:
                        valid = False
                else:
                    valid = isinstance(value, type(spec["default"]))
                if not valid or ("options" in spec and value not in spec["options"].values()):
                    raise ValueError(f"Invalid setting: {key}")
            if "panel-profiles-json" in imported:
                parse_profiles(imported["panel-profiles-json"]["value"])
        except (ValueError, TypeError, OSError, RecursionError) as error:
            if on_import_error is None:
                raise
            on_import_error(error)
            return
        # Validate first, then keep drafts for any fields omitted by a valid import.
        if not flush_pending_edits():
            return
        try:
            values = {key: imported[key]["value"] for key, item in settings.settings.items()
                      if key != local_key and "value" in item and key in imported}
            profile_base = None
            if "panel-profiles-json" not in values:
                profile_base = settings.get_settings()["panel-profiles-json"]["value"]
                parse_profiles(profile_base)
                document = json.loads(profile_base) if profile_base.strip() else {"profiles": {}}
                selected = str(values.get("selected-panel-id", settings.get_value("selected-panel-id")))
                profile = document["profiles"].get(selected)
                if profile is not None and any(key in values for key in _PROFILE_FIELDS):
                    for key, field in _PROFILE_FIELDS.items():
                        if key in values:
                            profile.setdefault("values", {})[field] = copy.deepcopy(values[key])
                    values["panel-profiles-json"] = json.dumps(document, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
            apply_values(values, profile_base)
        except Exception as error:
            if on_settings_error is None:
                raise
            on_settings_error(error)

    def reset_to_defaults():
        try:
            apply_values({key: copy.deepcopy(item["default"]) for key, item in settings.settings.items()
                          if key != local_key and "value" in item})
        except Exception as error:
            if on_settings_error is None:
                raise
            on_settings_error(error)

    settings.save_to_file = save_to_file
    settings.load_from_file = load_from_file
    settings.reset_to_defaults = reset_to_defaults
    settings._adaptive_panel_local_settings = True


def standard_icon_size(thickness):
    """Mirror Cinnamon's toStandardIconSize() for the size shown in Automatic mode."""
    thickness = int(thickness)
    if thickness < 22:
        return 16
    if thickness < 24:
        return 22
    if thickness < 32:
        return 24
    if thickness < 48:
        return 32
    return 48


class NativeZoneIconSizeEditor:
    """Rows that edit Cinnamon's colour icon size of each zone of the selected panel.

    The native key is the only storage. Edits are written to it directly and
    external changes (Cinnamon's Panel settings, another editor) refresh the rows.
    """

    WRITE_DELAY_MS = 250

    def __init__(self, bridge, on_error, cinnamon=None):
        self._bridge = bridge
        self._on_error = on_error
        self._cinnamon = cinnamon if cinnamon is not None else bridge.cinnamon
        self._updating = False
        self._pending = {}
        self._timer = 0
        self._destroyed = False
        self.rows = []
        self._zones = {}
        for zone in ZONE_ICON_ZONES:
            label = Gtk.Label()
            label.set_xalign(0)
            label.set_hexpand(True)
            mode = Gtk.ComboBoxText()
            mode.append("auto", _("Automatic"))
            mode.append("panel", _("Panel thickness"))
            mode.append("custom", _("Custom"))
            spin = Gtk.SpinButton.new_with_range(ZONE_ICON_MIN, ZONE_ICON_MAX, 1)
            spin.set_digits(0)
            spin.set_valign(Gtk.Align.CENTER)
            unit = Gtk.Label(label=_("px"))
            controls = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
            controls.pack_start(mode, False, False, 0)
            controls.pack_start(spin, False, False, 0)
            controls.pack_start(unit, False, False, 0)
            row = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=16)
            row.set_hexpand(True)
            row.pack_start(label, True, True, 0)
            row.pack_end(controls, False, False, 0)
            label.set_mnemonic_widget(mode)
            mode.connect("changed", self._on_mode_changed, zone)
            spin.connect("value-changed", self._on_spin_changed, zone)
            self._zones[zone] = (label, mode, spin)
            self.rows.append(row)
        self.hint = Gtk.Label()
        self.hint.set_xalign(0)
        self.hint.set_line_wrap(True)
        self.hint.get_style_context().add_class("dim-label")
        self._signals = [
            self._cinnamon.connect("changed::" + ZONE_ICON_SIZES_KEY, self._on_native_changed),
            self._cinnamon.connect("changed::panels-height", self._on_native_changed),
        ]
        bridge.subscribe(self.refresh)

    def _panel(self):
        panel_id = self._bridge.selected_id()
        if panel_id is None:
            return None, None
        for entry in self._cinnamon.get_strv("panels-enabled"):
            parts = str(entry).split(":", 2)
            if len(parts) == 3 and parts[0] == str(panel_id):
                return str(panel_id), parts[2]
        return str(panel_id), None

    def _on_native_changed(self, *args):
        self.refresh()

    def refresh(self):
        if self._destroyed:
            return
        panel_id, position = self._panel()
        vertical = position in ("left", "right")
        names = {
            "left": _("Top zone") if vertical else _("Left zone"),
            "center": _("Center zone"),
            "right": _("Bottom zone") if vertical else _("Right zone"),
        }
        sizes = None
        if panel_id is not None and position is not None:
            try:
                sizes = zone_icon_sizes(self._cinnamon.get_string(ZONE_ICON_SIZES_KEY), panel_id)
            except (ValueError, TypeError):
                sizes = None
        thickness = native_panel_thickness(self._cinnamon.get_strv("panels-height"), panel_id) if panel_id else None
        limit = max(ZONE_ICON_MIN, min(ZONE_ICON_MAX, thickness or ZONE_ICON_MAX))
        self._updating = True
        try:
            for zone, (label, mode, spin) in self._zones.items():
                label.set_text(names[zone])
                value = None if sizes is None else sizes[zone]
                pending = self._pending.get((panel_id, zone))
                if pending is not None:
                    value = pending
                if value is None or value == ZONE_ICON_AUTO:
                    active, shown = "auto", standard_icon_size(limit)
                elif value == ZONE_ICON_PANEL:
                    active, shown = "panel", limit
                else:
                    active, shown = "custom", value
                spin.set_range(ZONE_ICON_MIN, max(limit, shown))
                spin.set_value(shown)
                mode.set_active_id(active)
                spin.set_sensitive(sizes is not None and active == "custom")
                mode.set_sensitive(sizes is not None)
        finally:
            self._updating = False
        if sizes is None:
            self.hint.set_text(_("This panel is not available, or Cinnamon’s icon size setting could not be read."))
        else:
            self.hint.set_text(_("This is Cinnamon’s own panel icon setting: changes here also appear in Cinnamon’s Panel settings, and vice versa. "
                                 "Sizes up to the panel thickness are available here; a larger size makes Cinnamon fall back to Automatic."))

    def _on_mode_changed(self, combo, zone):
        if self._updating:
            return
        active = combo.get_active_id()
        spin = self._zones[zone][2]
        spin.set_sensitive(active == "custom")
        value = {"auto": ZONE_ICON_AUTO, "panel": ZONE_ICON_PANEL}.get(active)
        self._queue(zone, int(spin.get_value()) if value is None else value, immediate=True)

    def _on_spin_changed(self, spin, zone):
        if self._updating or self._zones[zone][1].get_active_id() != "custom":
            return
        self._queue(zone, int(spin.get_value()))

    def _queue(self, zone, value, immediate=False):
        panel_id, _position = self._panel()
        if panel_id is None:
            return
        self._pending[(panel_id, zone)] = value
        if self._timer:
            GLib.source_remove(self._timer)
            self._timer = 0
        if immediate:
            self.flush()
        else:
            self._timer = GLib.timeout_add(self.WRITE_DELAY_MS, self._on_timer)

    def _on_timer(self):
        self._timer = 0
        self.flush()
        return False

    def flush(self):
        if self._timer:
            GLib.source_remove(self._timer)
            self._timer = 0
        if not self._pending:
            return True
        pending, self._pending = self._pending, {}
        try:
            raw = self._cinnamon.get_string(ZONE_ICON_SIZES_KEY)
            updated = raw
            for (panel_id, zone), value in pending.items():
                updated = with_zone_icon_size(updated, panel_id, zone, value)
            if updated != raw and not self._cinnamon.set_string(ZONE_ICON_SIZES_KEY, updated):
                raise OSError("could not write panel-zone-icon-sizes")
            return True
        except Exception as error:
            self.refresh()
            self._on_error(error)
            return False

    def destroy(self, *args):
        if self._destroyed:
            return
        self.flush()
        self._destroyed = True
        for signal in self._signals:
            self._cinnamon.disconnect(signal)
        self._signals = []
        self._bridge.unsubscribe(self.refresh)


class ApplicationRadiusRange(JSONSettingsRange):
    """Bound the editor by allocated app buttons without rewriting saved radii."""
    def __init__(self, key, settings, item):
        self.refreshing = True
        super().__init__(key, settings, item)
        self.refreshing = False

    def apply_later(self, *args):
        if self.refreshing:
            return
        shown = self.content_widget.get_value()
        saved = float(self.get_value())
        if shown == min(saved, self.content_widget.get_adjustment().get_upper()):
            if self.timer:
                GLib.source_remove(self.timer)
                self.timer = None
            return
        super().apply_later(*args)

    def round_value_to_step(self, widget, scroll, value, data=None):
        # XApp's integer-step rounding otherwise makes a fractional maximum unreachable.
        upper = widget.get_adjustment().get_upper()
        if value >= upper:
            widget.set_value(upper)
            return True
        return super().round_value_to_step(widget, scroll, value, data)

    def refresh_limit(self, limit):
        self.refreshing = True
        try:
            self.content_widget.set_range(0, limit)
            self.content_widget.set_value(min(float(self.get_value()), limit))
            self.max_label.set_text(f"{limit:g}px")
        finally:
            self.refreshing = False


class ScrollableSettingsPage(SettingsPage):
    """Settings page with independent scrolling and optional per-panel editor."""

    def __init__(self, page_info, settings):
        super().__init__()

        for setter in (
            self.set_margin_start,
            self.set_margin_end,
            self.set_margin_top,
            self.set_margin_bottom,
        ):
            setter(0)
        self.set_spacing(0)
        self.set_hexpand(True)
        self.set_vexpand(True)

        self._settings = settings
        self._page_info = page_info
        self._schema = self._load_schema()
        self._layout = self._schema["layout"]
        self._profile_aware = bool(page_info.get("profile-aware", False))
        self._updating_header = False
        self._contextual_widgets = {}
        self._profile_sections = []
        self._preset_box = None
        self._contextual_refresh_id = 0
        self._vertical_notice = None
        self._radius_widget = None
        self._radius_refresh_id = 0
        self._radius_request = None
        self._radius_panel = None
        self._zone_icon_editor = None
        self._bridge = None
        if not getattr(settings, "_adaptive_panel_report_error", None):
            settings._adaptive_panel_report_error = self._report_settings_error
        self._editor_bridge = _bridge_for(settings, self._schema)
        self._bridge = self._editor_bridge if self._profile_aware else None
        if self._bridge:
            _protect_local_settings(settings, self._bridge._parse_document,
                                    self._report_import_error, self._report_settings_error,
                                    lambda error: self._report_settings_error(error, reload_settings=False))
            self.connect("hierarchy-changed", self._attach_editor_window)

        self._scroller = Gtk.ScrolledWindow()
        self._scroller.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)
        self._scroller.set_hexpand(True)
        self._scroller.set_vexpand(True)
        self._scroller.set_overlay_scrolling(False)
        self._scroller.set_shadow_type(Gtk.ShadowType.NONE)

        self._content = SettingsPage()
        self._content.set_hexpand(True)
        self._content.set_vexpand(False)

        viewport = Gtk.Viewport()
        viewport.set_shadow_type(Gtk.ShadowType.NONE)
        viewport.add(self._content)
        self._scroller.add(viewport)
        self.pack_start(self._scroller, True, True, 0)

        if self._profile_aware:
            self._build_panel_header()
        self._build_sections()
        if self._bridge:
            self._bridge.subscribe(self._refresh_profile_context)
        if self._radius_widget is not None:
            self._radius_refresh_id = GLib.timeout_add(500, self._refresh_radius_limit)
        self.connect("destroy", self._on_destroy)
        if self._contextual_widgets or self._vertical_notice is not None:
            self._schedule_post_show_visibility_refresh()

    def _attach_editor_window(self, page, previous_toplevel):
        window = self.get_toplevel()
        if isinstance(window, Gtk.Window):
            self._editor_bridge.attach_editor_window(window)

    def _load_schema(self):
        schema_path = Path(__file__).with_name("settings-schema.json")
        with schema_path.open("r", encoding="utf-8") as handle:
            return _translate_schema_display_strings(json.load(handle))

    def _report_import_error(self, error):
        print("Adaptive Panel: import rejected:", error)
        parent = self.get_toplevel()
        dialog = Gtk.MessageDialog(
            transient_for=parent if isinstance(parent, Gtk.Window) else None,
            flags=Gtk.DialogFlags.MODAL | Gtk.DialogFlags.DESTROY_WITH_PARENT,
            message_type=Gtk.MessageType.ERROR, buttons=Gtk.ButtonsType.CLOSE,
            text=_("Could not import settings"),
        )
        dialog.format_secondary_text(_("The file contains invalid or unsupported settings. No preferences were changed."))
        dialog.run()
        dialog.destroy()

    def _report_settings_error(self, error, reload_settings=True):
        print("Adaptive Panel: operation failed:", error)
        bridge = self._bridge or getattr(self._settings, "_adaptive_panel_bridge", None)
        if reload_settings and bridge and not bridge.write_error:
            bridge.write_error = True
            bridge._notify()
        parent = self.get_toplevel()
        dialog = Gtk.MessageDialog(
            transient_for=parent if isinstance(parent, Gtk.Window) else None,
            flags=Gtk.DialogFlags.MODAL | Gtk.DialogFlags.DESTROY_WITH_PARENT,
            message_type=Gtk.MessageType.ERROR, buttons=Gtk.ButtonsType.CLOSE,
            text=_("Could not complete the operation"),
        )
        message = (_("The operation did not finish. Close and reopen this window to reload the current settings.")
                   if reload_settings else _("Choose a writable destination and try exporting again."))
        dialog.format_secondary_text(message)
        dialog.run()
        dialog.destroy()

    def _report_native_setting_error(self, error):
        print("Adaptive Panel: native panel setting failed:", error)
        parent = self.get_toplevel()
        dialog = Gtk.MessageDialog(
            transient_for=parent if isinstance(parent, Gtk.Window) else None,
            flags=Gtk.DialogFlags.MODAL | Gtk.DialogFlags.DESTROY_WITH_PARENT,
            message_type=Gtk.MessageType.ERROR, buttons=Gtk.ButtonsType.CLOSE,
            text=_("Could not complete the operation"),
        )
        dialog.format_secondary_text(_("Cinnamon’s panel setting could not be changed. Try again."))
        dialog.run()
        dialog.destroy()

    def _run_profile_action(self, action, *args):
        try:
            return action(*args)
        except Exception as error:
            if self._bridge:
                self._bridge.write_error = True
                self._bridge._notify()
            self._report_settings_error(error)

    def _row(self, label_text, control, tooltip=None, label_target=None):
        row = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=16)
        row.set_hexpand(True)
        label = Gtk.Label(label=label_text)
        label.set_xalign(0)
        label.set_hexpand(True)
        label.set_mnemonic_widget(label_target or control)
        if tooltip:
            label.set_tooltip_text(tooltip)
            control.set_tooltip_text(tooltip)
        row.pack_start(label, True, True, 0)
        row.pack_end(control, False, False, 0)
        return row

    def _build_panel_header(self):
        section = self._content.add_section(_("Selected panel"))

        summary = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=3)
        summary.set_hexpand(True)
        summary.set_margin_top(4)
        summary.set_margin_bottom(4)
        self._selected_title = Gtk.Label()
        self._selected_title.set_xalign(0)
        self._selected_title.set_use_markup(True)
        self._selected_subtitle = Gtk.Label()
        self._selected_subtitle.set_xalign(0)
        self._selected_subtitle.set_line_wrap(True)
        self._selected_subtitle.get_style_context().add_class("dim-label")
        summary.pack_start(self._selected_title, False, False, 0)
        summary.pack_start(self._selected_subtitle, False, False, 0)
        section.add_row(summary)

        self._panel_combo = Gtk.ComboBoxText()
        self._panel_combo.set_hexpand(False)
        self._panel_combo.connect("changed", self._on_panel_combo_changed)
        section.add_row(self._row(_("Panel"), self._panel_combo,
                                  _("Choose which panel will be edited on this tab.")))

        self._enabled_switch = Gtk.Switch()
        self._enabled_switch.set_valign(Gtk.Align.CENTER)
        self._enabled_switch.connect("notify::active", self._on_enabled_changed)
        section.add_row(self._row(_("Customization"), self._enabled_switch,
                                  _("Disabled: this panel returns to Cinnamon’s native behavior and appearance.")))

        if "color-section" in self._page_info.get("sections", []):
            preset_box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
            self._preset_box = preset_box
            self._preset_combo = Gtk.ComboBoxText()
            for key, label in (("system", _("System")), ("discreet", _("Discreet")),
                               ("dock", _("Floating dock")), ("colorful", _("Colorful"))):
                self._preset_combo.append(key, label)
            self._preset_combo.set_active_id("system")
            apply_button = Gtk.Button(label=_("Apply preset"))
            apply_button.connect("clicked", self._on_preset_clicked)
            preset_box.pack_start(self._preset_combo, False, False, 0)
            preset_box.pack_start(apply_button, False, False, 0)
            section.add_row(self._row(_("Visual preset"), preset_box,
                                      _("Applies immediately to this panel. System disables customization without deleting your values. Use Cinnamon’s settings menu to export or import."), self._preset_combo))

        copy_box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
        self._copy_combo = Gtk.ComboBoxText()
        self._copy_button = Gtk.Button(label=_("Copy"))
        self._copy_button.connect("clicked", self._on_copy_clicked)
        copy_box.pack_start(self._copy_combo, False, False, 0)
        copy_box.pack_start(self._copy_button, False, False, 0)
        section.add_row(self._row(_("Copy from"), copy_box,
                                  _("Copies appearance and behavior; this panel’s enabled state is not changed."), self._copy_combo))

        reset_box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
        self._reset_panel_button = Gtk.Button(label=_("Reset this panel"))
        self._reset_panel_button.connect("clicked", self._on_reset_panel_clicked)
        self._reset_all_button = Gtk.Button(label=_("Reset all"))
        self._reset_all_button.connect("clicked", self._on_reset_all_clicked)
        reset_box.pack_start(self._reset_panel_button, False, False, 0)
        reset_box.pack_start(self._reset_all_button, False, False, 0)
        section.add_row(self._row(_("Reset"), reset_box,
                                  _("Restores default values and disables customization. The global window configuration is not changed.")))

        # Geometry is the place where orientation semantics matter most.  Show a
        # concise compatibility note only for a selected vertical Cinnamon panel.
        if "width-section" in self._page_info.get("sections", []):
            notice = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=10)
            notice.set_hexpand(True)
            notice.set_margin_top(4)
            notice.set_margin_bottom(4)
            icon = Gtk.Image.new_from_icon_name("dialog-information-symbolic", Gtk.IconSize.MENU)
            icon.set_valign(Gtk.Align.START)
            label = Gtk.Label(
                label=_(
                    "Vertical panel: some Cinnamon applets may not provide a vertical layout. "
                    "Adaptive Panel does not modify the internal layout or applet menus."
                )
            )
            label.set_xalign(0)
            label.set_line_wrap(True)
            label.set_hexpand(True)
            notice.pack_start(icon, False, False, 0)
            notice.pack_start(label, True, True, 0)
            section.add_row(notice)
            self._vertical_notice = notice

        profile_note = _("Only this panel is edited on the Opacity, Geometry, Style and Behavior tabs. Each panel keeps its own profile. Windows is a global setting.")
        if "panel-menu-section" in self._page_info.get("sections", []):
            profile_note += " " + _("Options in the Panel menu (global) section affect all panels.")
        section.add_row(Text(profile_note))

    def _refresh_profile_context(self):
        self._refresh_panel_header()
        self._refresh_contextual_controls()
        if self._radius_widget is not None and not self._radius_widget.timer:
            self._refresh_radius_limit()

    def _refresh_radius_limit(self):
        if self._radius_widget is None or not self._bridge or self._radius_widget.timer:
            return GLib.SOURCE_CONTINUE
        mapped = getattr(self, "get_mapped", None)
        if callable(mapped) and not mapped():
            return GLib.SOURCE_CONTINUE
        panel_id = self._bridge.selected_id()
        if panel_id != self._radius_panel:
            self._radius_panel = panel_id
            self._radius_widget.refresh_limit(64)
        if not panel_id:
            return GLib.SOURCE_CONTINUE
        bus = getattr(self._bridge, "_monitor_bus", None)
        if bus is None:
            self._read_legacy_radius_limit(panel_id)
        elif self._radius_request is None:
            request = Gio.Cancellable()
            self._radius_request = request
            bus.call("org.Cinnamon", "/org/Cinnamon/AdaptivePanel", "org.Cinnamon.AdaptivePanel",
                     "GetApplicationRadiusLimit", GLib.Variant("(s)", (panel_id,)), None,
                     Gio.DBusCallFlags.NO_AUTO_START, 350, request, self._on_radius_reply, (panel_id, request))
        return GLib.SOURCE_CONTINUE

    def _on_radius_reply(self, bus, result, context):
        panel_id, request = context
        if request is not self._radius_request:
            return
        self._radius_request = None
        if panel_id != self._bridge.selected_id():
            self._refresh_radius_limit()
            return
        if self._radius_widget.timer:
            return
        try:
            limit, = bus.call_finish(result).unpack()
        except GLib.Error:
            self._read_legacy_radius_limit(panel_id)
            return
        if math.isfinite(limit) and 0 <= limit <= 64:
            self._radius_widget.refresh_limit(limit or 64)

    def _read_legacy_radius_limit(self, panel_id):
        try:
            path = Path(GLib.get_user_runtime_dir() or GLib.get_tmp_dir()) / f"{I18N_DOMAIN}-state.json"
            data = json.loads(path.read_text(encoding="utf-8"))
            panel = next(p for p in data["panels"] if str(p["panelId"]) == panel_id)
            limit = float(panel["applicationRadiusLimit"])
            if math.isfinite(limit) and 0 < limit <= 64:
                self._radius_widget.refresh_limit(limit)
        except (OSError, ValueError, TypeError, KeyError, StopIteration):
            pass

    def _on_destroy(self, *args):
        if self._contextual_refresh_id:
            GLib.source_remove(self._contextual_refresh_id)
            self._contextual_refresh_id = 0
        self._stop_radius_refresh()
        zone_icon_editor = getattr(self, "_zone_icon_editor", None)
        if zone_icon_editor is not None:
            self._zone_icon_editor = None
            zone_icon_editor.destroy()
        if self._bridge:
            self._bridge.unsubscribe(self._refresh_profile_context)

    def _stop_radius_refresh(self, *args):
        if self._radius_refresh_id:
            GLib.source_remove(self._radius_refresh_id)
            self._radius_refresh_id = 0
        if self._radius_request is not None:
            request, self._radius_request = self._radius_request, None
            request.cancel()
        if self._radius_widget is not None and self._radius_widget.timer:
            GLib.source_remove(self._radius_widget.timer)
            self._radius_widget.timer = None

    def _refresh_panel_header(self):
        if not self._bridge:
            return
        self._updating_header = True
        try:
            selected = self._bridge.selected_id()
            entries = self._bridge.entries()

            self._panel_combo.remove_all()
            active_index = -1
            for index, (panel_id, label, present) in enumerate(entries):
                self._panel_combo.append(panel_id, label)
                if panel_id == selected:
                    active_index = index
            if selected is not None:
                self._panel_combo.set_active_id(selected)
            elif active_index >= 0:
                self._panel_combo.set_active(active_index)

            profile = self._bridge.selected_profile()
            editable = not (self._bridge.invalid_profiles or getattr(self._bridge, "write_error", False))
            self._panel_combo.set_sensitive(editable)
            self._enabled_switch.set_active(bool(profile and profile.get("enabled")))
            self._enabled_switch.set_sensitive(editable and profile is not None)
            title, subtitle, present = self._bridge.selected_descriptor()
            self._selected_title.set_markup(f"<b>{html.escape(title)}</b>")
            self._selected_subtitle.set_text(subtitle)
            self._refresh_vertical_notice(profile)
            self._reset_panel_button.set_sensitive(editable and profile is not None)
            self._reset_all_button.set_sensitive(editable and bool(entries))
            for section in self._profile_sections:
                section.set_sensitive(editable and profile is not None)
            if self._preset_box is not None:
                self._preset_box.set_sensitive(editable and profile is not None)

            copy_source = self._copy_combo.get_active_id()
            self._copy_combo.remove_all()
            first_source = None
            for panel_id, label, present in entries:
                if panel_id == selected:
                    continue
                self._copy_combo.append(panel_id, label)
                if first_source is None:
                    first_source = panel_id
            if copy_source is not None:
                self._copy_combo.set_active_id(copy_source)
            if self._copy_combo.get_active_id() is None and first_source is not None:
                self._copy_combo.set_active_id(first_source)
            self._copy_combo.set_sensitive(editable and first_source is not None)
            self._copy_button.set_sensitive(editable and first_source is not None and profile is not None)
        finally:
            self._updating_header = False

    def _schedule_post_show_visibility_refresh(self):
        if self._contextual_refresh_id:
            return
        self._contextual_refresh_id = GLib.idle_add(self._refresh_post_show_visibility_idle)

    def _refresh_post_show_visibility_idle(self):
        self._contextual_refresh_id = 0
        self._refresh_contextual_controls()
        self._refresh_vertical_notice()
        return GLib.SOURCE_REMOVE

    def _refresh_vertical_notice(self, profile=None):
        if self._vertical_notice is None:
            return
        if profile is None and self._bridge:
            profile = self._bridge.selected_profile()
        position = profile.get("lastPosition") if profile else None
        XAppSettingsCompat.set_row_visible(
            self._vertical_notice, position in ("left", "right")
        )

    def _refresh_contextual_controls(self):
        if not self._contextual_widgets:
            return
        for key, widget in self._contextual_widgets.items():
            source_key, allowed = _CONTEXTUAL_VISIBILITY[key]
            try:
                value = str(self._settings.get_value(source_key) or "")
            except Exception:
                value = ""
            XAppSettingsCompat.set_row_visible(widget, value in allowed)

    def _on_panel_combo_changed(self, combo):
        if self._updating_header or not self._bridge:
            return
        panel_id = combo.get_active_id()
        if panel_id:
            self._run_profile_action(self._bridge.select, panel_id)

    def _on_enabled_changed(self, switch, pspec):
        if self._updating_header or not self._bridge:
            return
        self._run_profile_action(self._bridge.set_enabled, switch.get_active())

    def _on_preset_clicked(self, button):
        if not self._bridge:
            return
        name = self._preset_combo.get_active_id()
        if not self._bridge.preset_discards_edits(name) or self._confirm_replacement(
            _("Replace your appearance settings?"),
            _("The preset replaces the appearance you edited on this panel. This cannot be undone."),
            _("Replace"),
        ):
            self._run_profile_action(self._bridge.apply_preset, name)

    def _on_copy_clicked(self, button):
        if not self._bridge:
            return
        source = self._copy_combo.get_active_id()
        if source and (not self._bridge.copy_discards_edits(source) or self._confirm_replacement(
            _("Replace this panel’s settings?"),
            _("The copied settings replace all the values you edited on this panel. This cannot be undone."),
            _("Replace"),
        )):
            self._run_profile_action(self._bridge.copy_from, source)

    def _confirm_replacement(self, title, message, action):
        parent = self.get_toplevel()
        dialog = Gtk.MessageDialog(
            transient_for=parent if isinstance(parent, Gtk.Window) else None,
            modal=True,
            message_type=Gtk.MessageType.WARNING,
            buttons=Gtk.ButtonsType.CANCEL,
            text=title,
        )
        dialog.format_secondary_text(message)
        dialog.add_button(action, Gtk.ResponseType.OK)
        destructive = dialog.get_widget_for_response(Gtk.ResponseType.OK)
        if destructive is not None:
            destructive.get_style_context().add_class("destructive-action")
        dialog.set_default_response(Gtk.ResponseType.CANCEL)
        response = dialog.run()
        dialog.destroy()
        return response == Gtk.ResponseType.OK

    def _on_reset_panel_clicked(self, button):
        if not self._bridge:
            return
        title, _subtitle, _present = self._bridge.selected_descriptor()
        if self._confirm_replacement(
            _("Reset this panel?"),
            _("%s will return to default values and customization will be disabled. The global window configuration will be kept.") % title,
            _("Reset"),
        ):
            self._run_profile_action(self._bridge.reset_selected)

    def _on_reset_all_clicked(self, button):
        if not self._bridge:
            return
        if self._confirm_replacement(
            _("Reset all panels?"),
            _("All panel profiles will return to default values and be disabled. The global window configuration will be kept."),
            _("Reset"),
        ):
            self._run_profile_action(self._bridge.reset_all)

    def _build_sections(self):
        for section_key in self._page_info.get("sections", []):
            section_def = self._layout[section_key]

            if "dependency" in section_def:
                revealer = JSONSettingsRevealer(
                    self._settings, section_def["dependency"]
                )
                section = self._content.add_reveal_section(
                    section_def["title"], revealer=revealer
                )
            else:
                section = self._content.add_section(section_def["title"])

            if self._profile_aware and section_key != "panel-menu-section":
                self._profile_sections.append(section)

            if section_def.get("native") and self._bridge:
                self._build_native_section(section_def["native"], section)

            for key in section_def.get("keys", []):
                item = self._schema[key]
                widget = self._create_widget(key, item)
                if widget is None:
                    continue

                if "dependency" in item:
                    revealer = JSONSettingsRevealer(
                        self._settings, item["dependency"]
                    )
                    section.add_reveal_row(widget, revealer=revealer)
                else:
                    section.add_row(widget)

                if key in _CONTEXTUAL_VISIBILITY:
                    # Resolve the SettingsSection wrapper lazily.  At build time
                    # we retain the canonical settings widget; after Cinnamon's
                    # show_all() we climb to the outer separator+row Gtk.Box.
                    self._contextual_widgets[key] = widget

    def _build_native_section(self, native_key, section):
        """Sections whose rows edit a Cinnamon setting directly instead of a profile key."""
        if native_key != ZONE_ICON_SIZES_KEY:
            return
        self._zone_icon_editor = NativeZoneIconSizeEditor(
            self._bridge, self._report_native_setting_error
        )
        for row in self._zone_icon_editor.rows:
            section.add_row(row)
        section.add_row(self._zone_icon_editor.hint)

    def _create_widget(self, key, item):
        settings_type = item.get("type")

        if settings_type == "label":
            return Text(item.get("description", ""))

        class_name = _WIDGET_TYPES.get(settings_type)
        if class_name is None:
            return None

        widget_class = globals().get(class_name)
        if widget_class is None:
            return None

        if key == "window-indicator-background-radius":
            self._radius_widget = ApplicationRadiusRange(key, self._settings, item)
            widget = self._radius_widget
        else:
            widget = widget_class(key, self._settings, item)
        if isinstance(widget, (JSONSettingsRange, JSONSettingsSpinButton)):
            self._editor_bridge._timed_widgets.add(widget)
            widget.connect("destroy", self._stop_timed_widget)
        return widget

    def _stop_timed_widget(self, widget):
        self._editor_bridge._cancel_timed_edit(widget)
        self._editor_bridge._timed_widgets.discard(widget)
