#!/usr/bin/python3
import gi
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk, Gdk, Gio

from JsonSettingsWidgets import SettingsWidget

class MonitorSelector(SettingsWidget):
    def __init__(self, info, key, settings):
        SettingsWidget.__init__(self)
        self.key = key
        self.settings = settings
        self.info = info

        hbox = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=10)

        self.label = Gtk.Label(label=info.get("description", "Monitor:"))
        self.label.set_alignment(0.0, 0.5)

        self.combo = Gtk.ComboBoxText()

        monitors = self._get_muffin_monitors()
        if not monitors:
            monitors = self._get_gdk_monitors()

        for idx, label_text in monitors:
            self.combo.append(str(idx), label_text)

        try:
            current_val = self.settings.get_value(self.key)
            if current_val is None:
                current_val = 0
        except Exception:
            current_val = 0

        if not self.combo.set_active_id(str(current_val)):
            self.combo.set_active(0)

        self.combo.connect("changed", self.on_changed)

        hbox.pack_start(self.label, False, False, 0)
        hbox.pack_end(self.combo, False, False, 0)

        self.pack_start(hbox, True, True, 0)

        if "tooltip" in info:
            self.set_tooltip_text(info["tooltip"])

    def _get_muffin_monitors(self):
        try:
            bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
            result = bus.call_sync(
                "org.cinnamon.Muffin.DisplayConfig",
                "/org/cinnamon/Muffin/DisplayConfig",
                "org.cinnamon.Muffin.DisplayConfig",
                "GetCurrentState",
                None,
                None,
                Gio.DBusCallFlags.NONE,
                1000,
                None
            )
            _, physical_monitors, logical_monitors, _ = result.unpack()

            connector_names = {}
            for monitor_spec, _, props in physical_monitors:
                connector, _, product, _ = monitor_spec
                display_name = props.get("display-name") or product or connector
                connector_names[connector] = display_name

            monitors = []
            for i, logical_mon in enumerate(logical_monitors):
                linked_monitors = logical_mon[5]
                names = []
                for connector, _, product, _ in linked_monitors:
                    name = connector_names.get(connector) or product or connector
                    if name and name not in names:
                        names.append(name)

                label_base = " / ".join(names) if names else f"Display {i}"
                monitors.append((i, f"{label_base} ({i})"))

            return monitors
        except Exception as e:
            print(f"[Dock Settings] Muffin DisplayConfig unavailable, falling back to GDK: {e}")
            return []

    def _get_gdk_monitors(self):
        monitors = []
        try:
            display = Gdk.Display.get_default()
            n_monitors = display.get_n_monitors()
            for i in range(n_monitors):
                monitor = display.get_monitor(i)
                model = monitor.get_model() if monitor else None
                label_text = f"{model} ({i})" if model else f"Display {i}"
                monitors.append((i, label_text))
        except Exception as e:
            print(f"[Dock Settings] Error reading monitors: {e}")
            for i in range(4):
                monitors.append((i, f"Display {i}"))
        return monitors

    def on_changed(self, widget):
        val = self.combo.get_active_id()
        if val is not None:
            try:
                self.settings.set_value(self.key, int(val))
            except Exception as e:
                print(f"[Dock Settings] Error saving setting: {e}")
