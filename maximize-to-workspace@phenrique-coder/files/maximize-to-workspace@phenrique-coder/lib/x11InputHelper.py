#!/usr/bin/env python3
"""
Lightweight X11/XInput2 helper for Maximize to Workspace.

Captures:
- Global Super + Mouse Scroll (passive XGrabButton on root window) so scrolling
  with Super held switches workspaces over any X11 application without leaking
  scroll events to the window underneath.
- Clean Super key taps via XInput2 raw events so double-tapping Super rapidly
  can open Window Overview without conflicting with the menu applet's overlay-key.

Exits automatically when stdin reaches EOF (parent closed) or on SIGTERM/SIGINT.
"""

import argparse
import ctypes
from ctypes import (
    POINTER,
    Structure,
    byref,
    c_char_p,
    c_int,
    c_long,
    c_ubyte,
    c_uint,
    c_ulong,
    c_void_p,
)
import os
import select
import signal
import sys

XK_Super_L = 0xFFEB
XK_Super_R = 0xFFEC

ButtonPress = 4
GenericEvent = 35

ButtonPressMask = 1 << 2
LockMask = 1 << 1
Mod2Mask = 1 << 4
Mod4Mask = 1 << 6

GrabModeAsync = 1
CurrentTime = 0

XIAllMasterDevices = 1
XI_RawKeyPress = 13
XI_RawKeyRelease = 14
XI_RawButtonPress = 15

SCROLL_BUTTONS = (4, 5)
IGNORED_MODIFIER_MASKS = (
    0,
    LockMask,
    Mod2Mask,
    LockMask | Mod2Mask,
)


class XButtonEvent(Structure):
    _fields_ = [
        ("type", c_int),
        ("serial", c_ulong),
        ("send_event", c_int),
        ("display", c_void_p),
        ("window", c_ulong),
        ("root", c_ulong),
        ("subwindow", c_ulong),
        ("time", c_ulong),
        ("x", c_int),
        ("y", c_int),
        ("x_root", c_int),
        ("y_root", c_int),
        ("state", c_uint),
        ("button", c_uint),
        ("same_screen", c_int),
    ]


class XGenericEventCookie(Structure):
    _fields_ = [
        ("type", c_int),
        ("serial", c_ulong),
        ("send_event", c_int),
        ("display", c_void_p),
        ("extension", c_int),
        ("evtype", c_int),
        ("cookie", c_uint),
        ("data", c_void_p),
    ]


class XIRawEvent(Structure):
    _fields_ = [
        ("type", c_int),
        ("serial", c_ulong),
        ("send_event", c_int),
        ("display", c_void_p),
        ("extension", c_int),
        ("evtype", c_int),
        ("time", c_ulong),
        ("deviceid", c_int),
        ("sourceid", c_int),
        ("detail", c_int),
        ("flags", c_int),
    ]


class XIEventMask(Structure):
    _fields_ = [
        ("deviceid", c_int),
        ("mask_len", c_int),
        ("mask", POINTER(c_ubyte)),
    ]


class XEvent(ctypes.Union):
    _fields_ = [
        ("type", c_int),
        ("xbutton", XButtonEvent),
        ("xcookie", XGenericEventCookie),
        ("pad", c_long * 24),
    ]


XErrorHandlerFunc = ctypes.CFUNCTYPE(c_int, c_void_p, c_void_p)


def emit(line):
    try:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()
    except BrokenPipeError:
        sys.exit(0)


def main():
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--super-scroll", action="store_true")
    parser.add_argument("--super-double-tap", action="store_true")
    args, _ = parser.parse_known_args()

    if not args.super_scroll and not args.super_double_tap:
        return 0

    if os.environ.get("XDG_SESSION_TYPE") == "wayland" or os.environ.get("WAYLAND_DISPLAY"):
        return 0

    try:
        x11 = ctypes.CDLL("libX11.so.6")
    except OSError:
        return 0

    xi = None
    try:
        xi = ctypes.CDLL("libXi.so.6")
    except OSError:
        xi = None

    x11.XOpenDisplay.argtypes = [c_char_p]
    x11.XOpenDisplay.restype = c_void_p
    x11.XCloseDisplay.argtypes = [c_void_p]
    x11.XDefaultRootWindow.argtypes = [c_void_p]
    x11.XDefaultRootWindow.restype = c_ulong
    x11.XConnectionNumber.argtypes = [c_void_p]
    x11.XConnectionNumber.restype = c_int
    x11.XKeysymToKeycode.argtypes = [c_void_p, c_ulong]
    x11.XKeysymToKeycode.restype = c_ubyte
    x11.XQueryExtension.argtypes = [
        c_void_p,
        c_char_p,
        POINTER(c_int),
        POINTER(c_int),
        POINTER(c_int),
    ]
    x11.XQueryExtension.restype = c_int
    x11.XGrabButton.argtypes = [
        c_void_p,
        c_uint,
        c_uint,
        c_ulong,
        c_int,
        c_uint,
        c_int,
        c_int,
        c_ulong,
        c_ulong,
    ]
    x11.XUngrabButton.argtypes = [c_void_p, c_uint, c_uint, c_ulong]
    x11.XSync.argtypes = [c_void_p, c_int]
    x11.XPending.argtypes = [c_void_p]
    x11.XPending.restype = c_int
    x11.XNextEvent.argtypes = [c_void_p, POINTER(XEvent)]
    x11.XGetEventData.argtypes = [c_void_p, POINTER(XGenericEventCookie)]
    x11.XGetEventData.restype = c_int
    x11.XFreeEventData.argtypes = [c_void_p, POINTER(XGenericEventCookie)]
    x11.XSetErrorHandler.argtypes = [XErrorHandlerFunc]
    x11.XSetErrorHandler.restype = c_void_p

    if xi is not None:
        xi.XISelectEvents.argtypes = [c_void_p, c_ulong, POINTER(XIEventMask), c_int]
        xi.XISelectEvents.restype = c_int

    # Ignore non-fatal X11 errors (e.g. BadAccess if another app already grabbed a button)
    error_handler = XErrorHandlerFunc(lambda _dpy, _err: 0)
    x11.XSetErrorHandler(error_handler)

    dpy = x11.XOpenDisplay(None)
    if not dpy:
        return 0

    running = True

    def handle_signal(_signum, _frame):
        nonlocal running
        running = False

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    root = x11.XDefaultRootWindow(dpy)
    grabbed = []
    xi_opcode = -1

    super_keycodes = set()
    for ks in (XK_Super_L, XK_Super_R):
        kc = x11.XKeysymToKeycode(dpy, ks)
        if kc:
            super_keycodes.add(int(kc))

    try:
        if args.super_scroll:
            for button in SCROLL_BUTTONS:
                for extra_mod in IGNORED_MODIFIER_MASKS:
                    mods = Mod4Mask | extra_mod
                    x11.XGrabButton(
                        dpy,
                        button,
                        mods,
                        root,
                        0,
                        ButtonPressMask,
                        GrabModeAsync,
                        GrabModeAsync,
                        0,
                        0,
                    )
                    grabbed.append((button, mods))

        if xi is not None and super_keycodes:
            opcode = c_int(0)
            ev_base = c_int(0)
            err_base = c_int(0)
            if x11.XQueryExtension(
                dpy, b"XInputExtension", byref(opcode), byref(ev_base), byref(err_base)
            ):
                xi_opcode = opcode.value
                mask_len = 4
                mask_buf = (c_ubyte * mask_len)()
                for ev in (XI_RawKeyPress, XI_RawKeyRelease, XI_RawButtonPress):
                    mask_buf[ev >> 3] |= 1 << (ev & 7)
                evmask = XIEventMask(
                    deviceid=XIAllMasterDevices,
                    mask_len=mask_len,
                    mask=mask_buf,
                )
                xi.XISelectEvents(dpy, root, byref(evmask), 1)

        x11.XSync(dpy, 0)

        x11_fd = x11.XConnectionNumber(dpy)
        stdin_fd = sys.stdin.fileno()
        event = XEvent()

        super_down = set()
        super_dirty = False
        super_used_scroll = False

        while running:
            while x11.XPending(dpy) > 0:
                x11.XNextEvent(dpy, byref(event))
                ev_type = event.type

                if ev_type == ButtonPress:
                    btn = event.xbutton.button
                    if args.super_scroll and btn in SCROLL_BUTTONS:
                        super_dirty = True
                        super_used_scroll = True
                        emit("SCROLL_UP" if btn == 4 else "SCROLL_DOWN")
                elif ev_type == GenericEvent and xi_opcode >= 0:
                    cookie = event.xcookie
                    if cookie.extension == xi_opcode and x11.XGetEventData(
                        dpy, byref(cookie)
                    ):
                        try:
                            raw = ctypes.cast(cookie.data, POINTER(XIRawEvent)).contents
                            raw_type = cookie.evtype
                            detail = raw.detail

                            if raw_type == XI_RawKeyPress:
                                if detail in super_keycodes:
                                    if not super_down:
                                        super_dirty = False
                                        super_used_scroll = False
                                    super_down.add(detail)
                                elif super_down:
                                    super_dirty = True
                            elif raw_type == XI_RawButtonPress:
                                if super_down:
                                    super_dirty = True
                            elif raw_type == XI_RawKeyRelease:
                                if detail in super_keycodes:
                                    super_down.discard(detail)
                                    if not super_down:
                                        if super_used_scroll:
                                            emit("SUPER_SCROLL_RELEASE")
                                        elif not super_dirty and args.super_double_tap:
                                            emit("SUPER_TAP")
                                        super_dirty = False
                                        super_used_scroll = False
                        finally:
                            x11.XFreeEventData(dpy, byref(cookie))

            if not running:
                break

            try:
                readable, _, _ = select.select([x11_fd, stdin_fd], [], [], 1.0)
            except (InterruptedError, ValueError):
                break

            if stdin_fd in readable:
                try:
                    chunk = os.read(stdin_fd, 64)
                    if not chunk:
                        break
                except OSError:
                    break
    finally:
        for button, mods in grabbed:
            try:
                x11.XUngrabButton(dpy, button, mods, root)
            except Exception:
                pass
        try:
            x11.XSync(dpy, 0)
            x11.XCloseDisplay(dpy)
        except Exception:
            pass

    return 0


if __name__ == "__main__":
    sys.exit(main())
