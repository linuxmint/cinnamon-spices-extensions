#!/usr/bin/python3
# Animation style picker for the xl-Powdered Sugar settings window.
# A row of linked buttons, each showing how its style moves.

import copy
import math
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk, GLib
from xapp.SettingsWidgets import SettingsWidget
import gettext
import os

UUID = "xl-powdered-sugar@xlcheese"
gettext.bindtextdomain(UUID, os.path.expanduser("~/.local/share/locale"))


def _(text):
    return gettext.dgettext(UUID, text)


STYLES = [
    ("smooth",  _("Smooth"),  _("Eases in and out of the zoom")),
    ("bouncy",  _("Bouncy"),  _("Overshoots slightly, then settles")),
    ("elastic", _("Elastic"), _("Springs past the zoom size and wobbles")),
    ("spin",    _("Spin"),    _("Spins like a wheel while hovered, the way the pointer swept past it, then settles upright")),
    ("flip",    _("Flip"),    _("Turns once like a coin")),
    ("fisheye", _("Fisheye"), _("Follows the pointer: the nearest icon grows the most, its neighbors a little less")),
]

GRAPH_W, GRAPH_H = 76, 38

# Settings each style remembers for itself: field in "style-sizes" -> settings key.
SIZE_KEYS = {"zoom": "zoom-percent", "lift": "lift"}


def ease_in_out_cubic(t):
    return 4 * t * t * t if t < 0.5 else 1 - (-2 * t + 2) ** 3 / 2


def ease_out_back(t):
    s = 1.70158
    t -= 1
    return t * t * ((s + 1) * t + s) + 1


def ease_out_elastic(t):
    if t <= 0:
        return 0.0
    if t >= 1:
        return 1.0
    p = 0.3
    s = p / 4
    return 2 ** (-10 * t) * math.sin((t - s) * (2 * math.pi) / p) + 1


CURVES = {
    "smooth": ease_in_out_cubic,
    "bouncy": ease_out_back,
    "elastic": ease_out_elastic,
}

# Grow time relative to the shrink, as in the applet.
GROW_TIME = {"smooth": 1.0, "bouncy": 1.4, "elastic": 2.0}


# Cinnamon's number boxes start out blank when their value is 0 (GTK only
# writes the number in once the value changes). Write it in for every number
# box of this settings window.
def show_zero_values(widget):
    def walk(w):
        if isinstance(w, Gtk.SpinButton):
            if w.get_text() == "":
                w.set_text("%.*f" % (w.get_digits(), w.get_value()))
        elif isinstance(w, Gtk.Container):
            for c in w.get_children():
                walk(c)

    def run():
        top = widget.get_toplevel()
        if top is not None and top.is_toplevel():
            walk(top)
        return GLib.SOURCE_REMOVE

    GLib.timeout_add(500, run)
    widget.connect("map", lambda *a: GLib.idle_add(run))


class StylePicker(SettingsWidget):
    def __init__(self, info, key, settings):
        super(StylePicker, self).__init__()
        show_zero_values(self)
        self.key = key
        # One picker per settings page: "pl-zoom-style" works with "pl-zoom-percent",
        # "pl-lift" and "pl-style-sizes"; a plain "zoom-style" with the plain keys.
        self.prefix = key[:-len("zoom-style")] if key.endswith("zoom-style") else ""
        self.settings = settings
        self._updating = False
        self.buttons = {}

        row = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL)
        row.get_style_context().add_class("linked")
        row.set_homogeneous(True)
        row.set_hexpand(True)
        self.pack_start(row, True, True, 0)

        for value, label, tip in STYLES:
            button = Gtk.ToggleButton()
            button.set_tooltip_text(tip)
            inner = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2)
            inner.set_margin_top(3)
            inner.set_margin_bottom(2)
            area = Gtk.DrawingArea()
            area.set_size_request(GRAPH_W, GRAPH_H)
            area.connect("draw", self._draw, value)
            inner.pack_start(area, True, True, 0)
            inner.pack_start(Gtk.Label(label=label), False, False, 0)
            button.add(inner)
            button.connect("toggled", self._on_toggled, value)
            row.pack_start(button, True, True, 0)
            self.buttons[value] = button

        self.settings.listen(self.key, self._on_setting_changed)
        self._on_setting_changed(self.key, self.settings.get_value(self.key))

        # Each style remembers its own zoom size and lift ("style-sizes").
        self._applying_sizes = False
        for k in SIZE_KEYS.values():
            k = self.prefix + k
            if self._has(k):
                self.settings.listen(k, self._remember_sizes)
        self.show_all()

    # ---- value handling -----------------------------------------------------

    def _on_setting_changed(self, key, value):
        value = str(value).split(":")[0]   # v1.18 test values ended in ":2"
        if value not in self.buttons:
            value = "spin"
        self._updating = True
        for v, b in self.buttons.items():
            b.set_active(v == value)
        self._updating = False

    def _on_toggled(self, button, value):
        if self._updating:
            return
        if button.get_active():
            self.settings.set_value(self.key, value)
            self._on_setting_changed(self.key, value)
            self._apply_sizes(value)
        elif self.settings.get_value(self.key) == value:
            # Behave like radio buttons: the chosen one can't be switched off.
            self._updating = True
            button.set_active(True)
            self._updating = False

    # ---- each style's own zoom size and lift ---------------------------------

    def _has(self, key):
        # has_key() may be missing in older Cinnamon versions.
        try:
            return self.settings.has_key(key)
        except AttributeError:
            return key in getattr(self.settings, "settings", {})

    def _current_style(self):
        return str(self.settings.get_value(self.key)).split(":")[0]

    def _sizes(self):
        if not self._has(self.prefix + "style-sizes"):
            return None
        value = self.settings.get_value(self.prefix + "style-sizes")
        return copy.deepcopy(value) if isinstance(value, dict) else {}

    def _apply_sizes(self, style):
        # A style was picked: bring back its sizes. Setting them here updates
        # the fields in this window at once and saves them for the applet.
        sizes = self._sizes()
        if not sizes or style not in sizes:
            return
        self._applying_sizes = True
        try:
            for field, k in SIZE_KEYS.items():
                k = self.prefix + k
                v = sizes[style].get(field)
                if isinstance(v, (int, float)) and self._has(k):
                    self.settings.set_value(k, int(round(v)))
        finally:
            self._applying_sizes = False

    def _remember_sizes(self, key, value):
        # Zoom size or lift edited: keep it for the current style.
        if self._applying_sizes:
            return
        sizes = self._sizes()
        if sizes is None:
            return
        style = self._current_style()
        entry = {field: int(round(self.settings.get_value(self.prefix + k)))
                 for field, k in SIZE_KEYS.items() if self._has(self.prefix + k)}
        if sizes.get(style) == entry:
            return
        sizes[style] = entry
        self.settings.set_value(self.prefix + "style-sizes", sizes)

    # ---- drawing ------------------------------------------------------------

    def _draw(self, area, cr, value):
        w = area.get_allocated_width()
        h = area.get_allocated_height()
        ctx = area.get_style_context()
        c = ctx.get_color(ctx.get_state())
        cr.set_line_cap(1)   # round
        cr.set_line_join(1)  # round

        if value in CURVES:
            self._draw_curve(cr, w, h, c, CURVES[value], GROW_TIME[value])
        elif value == "spin":
            self._draw_spin(cr, w, h, c)
        elif value == "fisheye":
            self._draw_fisheye(cr, w, h, c)
        else:
            self._draw_flip(cr, w, h, c)
        return False

    def _draw_curve(self, cr, w, h, c, fn, grow_time):
        # Icon size over time: the grow (this style), a short hold while hovered,
        # then the shrink (always smooth). Bottom line = panel size, top line = zoom.
        lo, hi = -0.1, 1.45
        pad_x = 5
        hold = 0.25
        total = grow_time + hold + 1.0

        def px(t):
            return pad_x + t / total * (w - 2 * pad_x)

        def py(v):
            return h - 4 - (v - lo) / (hi - lo) * (h - 8)

        cr.set_source_rgba(c.red, c.green, c.blue, 0.25)
        cr.set_line_width(1)
        cr.set_dash([3, 3])
        for v in (0.0, 1.0):
            cr.move_to(px(0), round(py(v)) + 0.5)
            cr.line_to(px(total), round(py(v)) + 0.5)
        cr.stroke()
        cr.set_dash([])

        cr.set_source_rgba(c.red, c.green, c.blue, 0.9)
        cr.set_line_width(2)
        steps = 80
        cr.move_to(px(0), py(0))
        for i in range(1, steps + 1):
            t = i / steps
            cr.line_to(px(t * grow_time), py(fn(t)))
        cr.line_to(px(grow_time + hold), py(1))
        for i in range(1, steps + 1):
            t = i / steps
            cr.line_to(px(grow_time + hold + t), py(1 - ease_in_out_cubic(t)))
        cr.stroke()

    def _rounded_rect(self, cr, x, y, w, h, r):
        r = min(r, w / 2, h / 2)
        cr.new_sub_path()
        cr.arc(x + w - r, y + r, r, -math.pi / 2, 0)
        cr.arc(x + w - r, y + h - r, r, 0, math.pi / 2)
        cr.arc(x + r, y + h - r, r, math.pi / 2, math.pi)
        cr.arc(x + r, y + r, r, math.pi, 3 * math.pi / 2)
        cr.close_path()

    def _draw_fisheye(self, cr, w, h, c):
        # A row of icons standing on the panel line, rising to a peak under the
        # pointer (the middle one) and falling off on each side.
        n = 5
        base = h - 8
        rest = 11.0
        peak = min(h - 14, 30.0)
        gap = 3.0
        reach = 2.5
        sizes = []
        for i in range(n):
            d = min(1.0, abs(i - (n - 1) / 2) / reach)
            f = 0.5 * (1 + math.cos(math.pi * d))
            sizes.append(rest + (peak - rest) * f)
        total = sum(sizes) + gap * (n - 1)
        scale = min(1.0, (w - 8) / total)
        x = (w - total * scale) / 2

        cr.set_source_rgba(c.red, c.green, c.blue, 0.25)
        cr.set_line_width(1)
        cr.set_dash([3, 3])
        cr.move_to(3, round(base) + 0.5)
        cr.line_to(w - 3, round(base) + 0.5)
        cr.stroke()
        cr.set_dash([])

        for s in sizes:
            sw = s * scale
            self._rounded_rect(cr, x, base - sw, sw, sw, sw * 0.22)
            cr.set_source_rgba(c.red, c.green, c.blue, 0.18)
            cr.fill_preserve()
            cr.set_source_rgba(c.red, c.green, c.blue, 0.9)
            cr.set_line_width(1.6)
            cr.stroke()
            x += sw + gap * scale

        # The pointer, above the middle icon.
        mx = w / 2
        cr.set_source_rgba(c.red, c.green, c.blue, 0.9)
        cr.move_to(mx, 3)
        cr.line_to(mx, 11)
        cr.line_to(mx + 2.5, 8.5)
        cr.line_to(mx + 5.5, 10.5)
        cr.close_path()
        cr.fill()

    def _arrow_head(self, cr, x, y, angle, size):
        cr.move_to(x, y)
        cr.line_to(x - size * math.cos(angle - 0.5), y - size * math.sin(angle - 0.5))
        cr.move_to(x, y)
        cr.line_to(x - size * math.cos(angle + 0.5), y - size * math.sin(angle + 0.5))
        cr.stroke()

    def _draw_spin(self, cr, w, h, c):
        cx, cy = w / 2, h / 2
        r = min(w, h) / 2 - 7
        cr.set_source_rgba(c.red, c.green, c.blue, 0.9)
        cr.set_line_width(2)
        start, end = -math.pi / 2 + 0.35, -math.pi / 2 + 2 * math.pi - 0.35
        cr.arc(cx, cy, r, start, end)
        cr.stroke()
        # Arrow head at the end of the arc, pointing along it (clockwise).
        ex, ey = cx + r * math.cos(end), cy + r * math.sin(end)
        self._arrow_head(cr, ex, ey, end + math.pi / 2, 7)
        # A spoke, like a wheel.
        cr.set_source_rgba(c.red, c.green, c.blue, 0.45)
        cr.set_line_width(1.5)
        cr.move_to(cx, cy)
        cr.line_to(cx + (r - 5) * math.cos(0.6), cy + (r - 5) * math.sin(0.6))
        cr.stroke()
        cr.arc(cx, cy, 2, 0, 2 * math.pi)
        cr.fill()

    def _draw_flip(self, cr, w, h, c):
        cx, cy = w / 2, h / 2
        # The coin, seen part-way through its turn.
        cr.set_source_rgba(c.red, c.green, c.blue, 0.45)
        cr.set_line_width(1.5)
        cr.save()
        cr.translate(cx, cy)
        cr.scale(0.45, 1.0)
        cr.arc(0, 0, h / 2 - 8, 0, 2 * math.pi)
        cr.restore()
        cr.stroke()
        # Its vertical axis.
        cr.set_dash([3, 3])
        cr.move_to(round(cx) + 0.5, 3)
        cr.line_to(round(cx) + 0.5, h - 3)
        cr.stroke()
        cr.set_dash([])
        # Turning arrow around the axis.
        cr.set_source_rgba(c.red, c.green, c.blue, 0.9)
        cr.set_line_width(2)
        rx, ry = w / 2 - 8, 7
        cr.save()
        cr.translate(cx, cy)
        cr.scale(rx, ry)
        cr.arc(0, 0, 1, 0.3, math.pi - 0.3)
        cr.restore()
        cr.stroke()
        # Head at the left end, pointing back and up around the axis.
        a = math.pi - 0.3
        ex, ey = cx + rx * math.cos(a), cy + ry * math.sin(a)
        self._arrow_head(cr, ex, ey, math.pi + 0.35, 7)


# ---- click animation picker -------------------------------------------------
# A flatter second row: what the icon does when it is clicked.

CLICKS = [
    ("press",  _("Press"),  _("Dips in, as if pressed, and springs back")),
    ("pulse",  _("Pulse"),  _("Swells briefly, then settles")),
    ("hop",    _("Hop"),    _("Hops away from the panel and lands with a little bounce")),
    ("ripple", _("Ripple"), _("A fading copy ripples out from the icon")),
    ("jello",  _("Jello"),  _("Squashes and stretches, wobbling to rest")),
    ("off",    _("Off"),    _("No click animation")),
]

CLICK_W, CLICK_H = 44, 24


class ClickPicker(SettingsWidget):
    def __init__(self, info, key, settings):
        super(ClickPicker, self).__init__()
        self.key = key
        self.settings = settings
        self._updating = False
        self.buttons = {}

        row = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL)
        row.get_style_context().add_class("linked")
        row.set_homogeneous(True)
        row.set_hexpand(True)
        self.pack_start(row, True, True, 0)

        for value, label, tip in CLICKS:
            button = Gtk.ToggleButton()
            button.set_tooltip_text(tip)
            inner = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2)
            inner.set_margin_top(3)
            inner.set_margin_bottom(2)
            area = Gtk.DrawingArea()
            area.set_size_request(CLICK_W, CLICK_H)
            area.connect("draw", self._draw, value)
            inner.pack_start(area, True, True, 0)
            inner.pack_start(Gtk.Label(label=label), False, False, 0)
            button.add(inner)
            button.connect("toggled", self._on_toggled, value)
            row.pack_start(button, True, True, 0)
            self.buttons[value] = button

        self.settings.listen(self.key, self._on_setting_changed)
        self._on_setting_changed(self.key, self.settings.get_value(self.key))
        self.show_all()

    def _on_setting_changed(self, key, value):
        value = str(value)
        if value not in self.buttons:
            value = "press"
        self._updating = True
        for v, b in self.buttons.items():
            b.set_active(v == value)
        self._updating = False

    def _on_toggled(self, button, value):
        if self._updating:
            return
        if button.get_active():
            self.settings.set_value(self.key, value)
            self._on_setting_changed(self.key, value)
        elif self.settings.get_value(self.key) == value:
            self._updating = True
            button.set_active(True)
            self._updating = False

    # ---- drawing: a small icon (rounded square) and what happens to it -------

    def _box(self, cr, cx, cy, w, h, r=3):
        x, y = cx - w / 2, cy - h / 2
        cr.new_sub_path()
        cr.arc(x + w - r, y + r, r, -math.pi / 2, 0)
        cr.arc(x + w - r, y + h - r, r, 0, math.pi / 2)
        cr.arc(x + r, y + h - r, r, math.pi / 2, math.pi)
        cr.arc(x + r, y + r, r, math.pi, 3 * math.pi / 2)
        cr.close_path()

    def _draw(self, area, cr, value):
        w = area.get_allocated_width()
        h = area.get_allocated_height()
        ctx = area.get_style_context()
        c = ctx.get_color(ctx.get_state())
        cx, cy = w / 2, h / 2
        s = h - 8                       # the icon's size at rest
        solid = lambda a: cr.set_source_rgba(c.red, c.green, c.blue, a)
        cr.set_line_width(1.5)

        def outline(cx_, cy_, w_, h_, a, dashed=True):
            solid(a)
            if dashed:
                cr.set_dash([2, 2])
            self._box(cr, cx_, cy_, w_, h_)
            cr.stroke()
            cr.set_dash([])

        # Light solid box: where the icon starts. Dark dashed line: where it goes.
        start = lambda cx_, cy_, w_, h_: (solid(0.3), self._box(cr, cx_, cy_, w_, h_), cr.fill())
        goes = lambda cx_, cy_, w_, h_: outline(cx_, cy_, w_, h_, 0.9)
        if value == "press":
            start(cx, cy, s, s)
            goes(cx, cy, s * 0.66, s * 0.66)
        elif value == "pulse":
            start(cx, cy, s, s)
            goes(cx, cy, s + 6, s + 6)
        elif value == "hop":
            solid(0.45)
            cr.move_to(cx - s, h - 1.5)
            cr.line_to(cx + s, h - 1.5)
            cr.stroke()
            start(cx, h - 2.5 - s / 2, s, s)
            goes(cx, h - 2.5 - s / 2 - 6, s, s)
        elif value == "ripple":
            start(cx, cy, s, s)
            outline(cx, cy, s + 5, s + 5, 0.9)
            outline(cx, cy, s + 10, s + 10, 0.45)
        elif value == "jello":
            # Starts square on the panel, squashes against it.
            solid(0.45)
            cr.move_to(cx - s, h - 1.5)
            cr.line_to(cx + s, h - 1.5)
            cr.stroke()
            start(cx, h - 2.5 - s / 2, s, s)
            goes(cx, h - 2.5 - s * 0.35, s * 1.35, s * 0.7)
        else:  # off
            outline(cx, cy, s, s, 0.6, dashed=False)
        return False
