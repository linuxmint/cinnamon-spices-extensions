#!/usr/bin/python3
"""Tell the Pill what an AI tool is doing: pill-status.py NAME STATE [WM_CLASS]

STATE: working, needs, done, resume (working, but only if it was waiting), clear.
A hook's JSON on standard input is used only for its session_id. No text from the chat is stored.
"""
import hashlib, json, os, sys, time

name, state = sys.argv[1:3]
wm_class = sys.argv[3] if len(sys.argv) > 3 else ""
try:
    session = str(json.load(sys.stdin).get("session_id", "")) if not sys.stdin.isatty() else ""
except (ValueError, AttributeError):
    session = ""
folder = os.path.join(os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}", "pill", "agents")
path = os.path.join(folder, hashlib.sha1(f"{name}/{session}".encode()).hexdigest()[:16] + ".json")
try:
    with open(path) as f:
        old = json.load(f)
except (OSError, ValueError):
    old = {}
if state == "clear":
    if old:
        os.remove(path)
    sys.exit()
if state == "resume":
    if old.get("state") != "needs":
        sys.exit()
    state = "working"
if old.get("state") == state == "working":
    sys.exit()
since = old.get("started", time.time()) if state == "working" and old.get("state") == "needs" else time.time()
started = since if state == "working" else old.get("started", since)
os.makedirs(folder, mode=0o700, exist_ok=True)
part = f"{path}.{os.getpid()}.part"
with open(part, "w") as f:
    json.dump({"name": name, "state": state, "since": int(since), "started": int(started), "wm_class": wm_class}, f)
os.replace(part, path)
