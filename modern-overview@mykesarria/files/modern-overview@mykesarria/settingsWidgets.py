"""Validate native settings controls and keep their window resizable."""
import math
from gi.repository import GLib, Gtk
from JsonSettingsWidgets import JSONSettingsSwitch, JSONSettingsSpinButton, JSONSettingsIconChooser


class ScrollableSwitch(JSONSettingsSwitch):
    def __init__(self, properties, key, settings):
        super().__init__(key, settings, properties)
        self.connect('hierarchy-changed', self._enable_scroll)

    def map_get(self, value):
        if type(value) is not bool:
            value = self.settings.get_property(self.key, 'default')
        # Revealers read the model directly; canonicalize it without saving.
        self.settings.settings[self.key]['value'] = value
        return value

    def _enable_scroll(self, *_args):
        parent = self.get_parent()
        while parent is not None:
            if isinstance(parent, Gtk.ScrolledWindow):
                parent.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)
                return
            parent = parent.get_parent()


class ValidatedIconChooser(JSONSettingsIconChooser):
    def __init__(self, properties, key, settings):
        super().__init__(key, settings, properties)

    def map_get(self, value):
        return value if isinstance(value, str) and value.strip() else self.settings.get_property(self.key, 'default')

    def map_set(self, value):
        current = self.get_value()
        return current if value == self.map_get(current) else value


class InclusiveSpinButton(JSONSettingsSpinButton):
    # Cinnamon's spinbutton migration rejects its own inclusive endpoints.
    def __init__(self, properties, key, settings):
        super().__init__(key, settings, properties)
        # GTK writes the number when the value changes, so one that is 0 from
        # the start was shown as an empty field.
        self.content_widget.set_value(self.content_widget.get_value())

    def map_get(self, value):
        if type(value) not in (int, float) or (isinstance(value, float) and not math.isfinite(value)):
            value = self.settings.get_property(self.key, 'default')
        return max(self.settings.get_property(self.key, 'min'),
                   min(self.settings.get_property(self.key, 'max'), value))

    def apply_later(self, *args):
        # Native bindings emit value-changed while displaying loaded/imported values.
        if self.content_widget.get_value() == self.map_get(self.get_value()):
            if self.timer:
                GLib.source_remove(self.timer)
                self.timer = None
            return
        super().apply_later(*args)

    def set_value(self, value):
        current = self.get_value()
        if value == self.map_get(current):
            return
        if type(current) is bool:
            self.settings.settings[self.key]['value'] = self.map_get(current)
        super().set_value(value)
