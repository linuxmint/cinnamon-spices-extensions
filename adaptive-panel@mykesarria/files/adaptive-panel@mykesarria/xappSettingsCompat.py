#!/usr/bin/python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""XApp settings-widget compatibility boundary for Adaptive Panel.

Only this module knows the current GTK hierarchy created by
XApp SettingsSection.add_row()/add_reveal_row().  settingsPage.py should use
semantic helpers from here instead of walking XApp implementation details.
"""

import gi

gi.require_version("Gtk", "3.0")
from gi.repository import Gtk


class XAppSettingsCompat:
    """Small compatibility facade around XApp SettingsSection row layout."""

    @staticmethod
    def _find_ancestor(widget, gtk_type):
        current = widget
        while current is not None:
            if isinstance(current, gtk_type):
                return current
            try:
                current = current.get_parent()
            except Exception:
                return None
        return None

    @classmethod
    def row_container(cls, widget):
        """Return the visibility container for one SettingsSection row.

        Current XApp places a Gtk.ListBoxRow inside a Gtk.ListBox and wraps that
        list together with its separator in an outer Gtk.Box.  Hiding the outer
        box removes both row and separator.  Conservative fallbacks keep the
        control usable if a future XApp release changes this hierarchy.
        """
        row = cls._find_ancestor(widget, Gtk.ListBoxRow)
        if row is None:
            return widget

        try:
            list_box = row.get_parent()
        except Exception:
            list_box = None
        if not isinstance(list_box, Gtk.ListBox):
            return row

        try:
            wrapper = list_box.get_parent()
        except Exception:
            wrapper = None
        if isinstance(wrapper, Gtk.Box):
            return wrapper
        return row

    @classmethod
    def set_row_visible(cls, widget, visible):
        """Show or hide a complete XApp settings row including its separator."""
        target = cls.row_container(widget)
        target.set_visible(bool(visible))
        return target
