"""Use the installed wallet's own AT-SPI controls inside an isolated Linux desktop."""
import os
import sys
import time
import pyatspi


def wallet_apps(group):
    apps = []
    for app in pyatspi.Registry.getDesktop(0):
        try:
            if os.getpgid(app.get_process_id()) == group:
                apps.append(app)
        except (OSError, RuntimeError):
            continue
    return apps


def find(group, label, interactive):
    pending = wallet_apps(group)
    seen = 0
    while pending and seen < 1800:
        node = pending.pop()
        seen += 1
        try:
            if node.name == label:
                if not interactive:
                    return node
                action = node.queryAction()
                for i in range(action.nActions):
                    if action.getName(i).lower() in ("press", "click", "activate", "jump"):
                        if action.doAction(i):
                            return node
            pending.extend(node)
        except (LookupError, RuntimeError, NotImplementedError):
            continue
    return None


def wait_for(group, label, interactive):
    deadline = time.monotonic() + 24
    while time.monotonic() < deadline:
        if find(group, label, interactive) is not None:
            return
        time.sleep(.25)
    raise RuntimeError("Expected installed wallet control was unavailable")


if __name__ == "__main__":
    group = int(sys.argv[1])
    for title, next_title in (("Restore wallet data file", "Restore portable wallet data"),
                              ("Back to sign in", "Restore wallet data file")):
        wait_for(group, title, True)
        wait_for(group, next_title, False)
