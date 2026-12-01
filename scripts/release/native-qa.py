"""Prepare one immutably staged installer and exercise the installed wallet on a disposable host."""
from contextlib import contextmanager
import hashlib
import json
import os
import re
from pathlib import Path
import platform
import plistlib
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import threading
import time
import urllib.request

ROLES = {"macos-arm64": ("Darwin", "arm64"), "macos-x64": ("Darwin", "x86_64"),
         "linux-x86_64": ("Linux", "x86_64")}
APP = "Peacock Wallet.app"
IDENTIFIER = "app.user.wallet"
LINUX = "user-wallet-linux-x86_64.AppImage"


class CheckFailure(ValueError):
    """Only fixed, public verification labels can be reported by the wrapper."""


@contextmanager
def phase(label):
    try:
        yield
    except CheckFailure:
        raise
    except Exception:
        raise CheckFailure(label) from None


def require(ok, message):
    if not ok:
        raise CheckFailure(message)


def host(role):
    require(ROLES.get(role) == (platform.system(), platform.machine()), "Wrong native architecture")
    require(os.environ.get("GITHUB_ACTIONS") == "true" and
            os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted", "Expected a clean hosted runner")


def quiet(args, **kwargs):
    return subprocess.run(args, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                          timeout=90, **kwargs)


def read_hash(path):
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def apple_requirement(team):
    require(re.fullmatch(r"[A-Z0-9]{10}", team), "Invalid expected Apple team")
    # codesign treats a bare -R value as a filename. The equals sign selects literal source.
    return ("=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists "
            "and certificate leaf[field.1.2.840.113635.100.6.1.13] exists "
            + 'and certificate leaf[subject.OU] = "' + team + '"')


def inspect_app(app, version, architecture, signing_requirement):
    with phase("Mac app identity and version"):
        with (app / "Contents/Info.plist").open("rb") as f:
            info = plistlib.load(f)
        require(info["CFBundleIdentifier"] == IDENTIFIER and info["CFBundleShortVersionString"] == version,
                "Wrong app identifier or version")
        executable = info["CFBundleExecutable"]
        require(isinstance(executable, str) and executable and Path(executable).name == executable,
                "Invalid bundle executable")
        binary = app / "Contents/MacOS" / executable
    with phase("Mac app native architecture"):
        architectures = subprocess.check_output(["/usr/bin/lipo", "-archs", binary],
                                               text=True, stderr=subprocess.DEVNULL).split()
        require(architecture in architectures, "Wrong installer architecture")
    with phase("Mac app signature and approved Developer ID"):
        quiet(["/usr/bin/codesign", "--verify", "--deep", "--strict", "-R", signing_requirement, app])
    with phase("Mac app stapled notarization ticket"):
        quiet(["/usr/bin/xcrun", "stapler", "validate", app])
    with phase("Mac app Gatekeeper assessment"):
        quiet(["/usr/sbin/spctl", "--assess", "--type", "execute", app])
    return binary


def prepare(root, role):
    candidate = root / "candidate"
    config = json.loads((root / "config/src-tauri/tauri.conf.json").read_text())
    require(config["identifier"] == IDENTIFIER and config["productName"] == "Peacock Wallet", "Wrong product")
    installed = root / "installed"
    installed.mkdir(mode=0o700)
    if role.startswith("macos-"):
        dmg = candidate / f"user-wallet-{role}.dmg"
        requirement = apple_requirement(os.environ["EXPECTED_APPLE_TEAM"])
        with phase("Mac disk image integrity"):
            quiet(["/usr/bin/hdiutil", "verify", dmg])
        with phase("Mac disk image signature and approved Developer ID"):
            quiet(["/usr/bin/codesign", "--verify", "--strict", "-R", requirement, dmg])
        mount = root / "mounted"
        mount.mkdir()
        with phase("Mount Mac disk image read-only"):
            quiet(["/usr/bin/hdiutil", "attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount, dmg])
        try:
            with phase("Copy signed Mac application"):
                quiet(["/usr/bin/ditto", mount / APP, installed / APP])
        finally:
            with phase("Detach Mac disk image"):
                quiet(["/usr/bin/hdiutil", "detach", mount])
        executable = inspect_app(installed / APP, config["version"], ROLES[role][1], requirement)
        installer = dmg
    else:
        installer = candidate / LINUX
        executable = installed / LINUX
        shutil.copyfile(installer, executable)
        executable.chmod(0o700)
    # Only the launchable installation and its nonsecret identity survive the credential-bearing steps.
    state = dict(executable=str(executable.relative_to(installed)), sha256=read_hash(installer),
                 source=os.environ["RELEASE_SOURCE"], role=role)
    (root / "verified.json").write_text(json.dumps(state))
    shutil.rmtree(candidate)
    shutil.rmtree(root / "config")


def runtime_env(home, role):
    allowed = ("LANG", "TMPDIR", "DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XAUTHORITY")
    result = {key: os.environ[key] for key in allowed if key in os.environ}
    result.update(HOME=str(home), PATH="/usr/bin:/bin:/usr/sbin:/sbin",
                  USER=os.environ.get("USER", "runner"), LOGNAME=os.environ.get("LOGNAME", "runner"))
    if role == "linux-x86_64":
        result.update(APPIMAGE_EXTRACT_AND_RUN="1", NO_AT_BRIDGE="0", GTK_MODULES="gail:atk-bridge")
    return result


def check_bridge(url, context=None):
    request = urllib.request.Request(url + "/getVersion", data=b"{}",
              headers={"Origin": "http://127.0.0.1:7171", "Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=3, context=context) as response:
        require(response.status == 200 and json.loads(response.read(4096))["version"] == "wallet-brc100-1.0.0",
                "Wrong installed bridge response")


class TrustDecision:
    """Keep two booleans only, discarding all native output as it is read."""
    def __init__(self):
        self.requested = threading.Event()
        self.completed = threading.Event()

    def observe(self, pipe):
        for line in iter(lambda: pipe.readline(4096), b""):
            if b"Requesting macOS authorization for local HTTPS certificate trust." in line:
                self.requested.set()
            elif (b"macOS authorized the local HTTPS certificate." in line or
                  b"macOS did not enable system trust for local HTTPS:" in line):
                self.completed.set()


def consent_windows(helper, env):
    report = subprocess.check_output([helper, "consent-windows"], env=env, timeout=7, stderr=subprocess.DEVNULL)
    return {value for value in report.splitlines() if value.isdigit()}


def quit_with_pending_consent(helper, process, decision, env):
    # The current application asks Security.framework in-process. No certutil/security
    # child PID represents the authorization. Pair its own pending request with the OS window.
    windows = consent_windows(helper, env)
    require(decision.requested.is_set() and not decision.completed.is_set() and windows,
            "Pending native authorization was not observed")
    with phase("Normal wallet quit"):
        quiet([helper, "quit", str(process.pid)], env=env)
        require(process.wait(timeout=12) == 0, "Normal wallet quit failed")
    deadline = time.monotonic() + 8
    while windows.intersection(consent_windows(helper, env)):
        require(time.monotonic() < deadline, "Wallet authorization dialog survived ordinary quit")
        time.sleep(0.25)


def exercise(root, role):
    installed = root / "installed"
    state = json.loads((root / "verified.json").read_text())
    require(state["role"] == role and state["source"] == os.environ["RELEASE_SOURCE"], "Wrong installation")
    binary = (installed / state["executable"]).resolve()
    require(binary.is_relative_to(installed) and binary.is_file(), "Missing approved executable")
    require(not (root / "candidate").exists() and not (root / "config").exists(), "Decrypted inputs remain")
    for port in (3301, 3321, 2121):
        with phase("Local wallet bridge ports already in use"), socket.socket() as sock:
            sock.bind(("127.0.0.1", port))
    if role == "linux-x86_64":
        home = root / "profile"
        home.mkdir(mode=0o700)
        data = home / ".local/share" / IDENTIFIER
    else:
        home = Path.home()
        data = home / "Library/Application Support" / IDENTIFIER
    require(not data.exists(), "Disposable profile must be empty")
    cert = data / "certificates/metanet-localhost.pem"
    env = runtime_env(home, role)
    scripts = Path(__file__).resolve().parent
    mac = role.startswith("macos-")
    helper = root / "mac-controls"
    if mac:
        require(not consent_windows(helper, env), "Runner already has an authorization dialog")
    decision = TrustDecision()
    process = subprocess.Popen([str(binary)], env=env, cwd=installed, stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE if mac else subprocess.DEVNULL, stderr=subprocess.STDOUT, start_new_session=True)
    if mac:
        threading.Thread(target=decision.observe, args=(process.stdout,), daemon=True).start()
    try:
        if role.startswith("macos-"):
            try:
                quiet([helper, "navigate", str(process.pid)], env=env)
            except subprocess.CalledProcessError as error:
                if error.returncode == 77:
                    raise CheckFailure("Hosted accessibility permission unavailable") from None
                raise CheckFailure("Mac native recovery navigation") from None
        else:
            with phase("Linux native recovery navigation"):
                quiet(["/usr/bin/python3", "-B", scripts / "linux-qa-controls.py", str(process.pid)], env=env)
        deadline = time.monotonic() + 30
        while True:
            require(process.poll() is None, "Installed app closed")
            try:
                with phase("Installed HTTP wallet bridge"):
                    check_bridge("http://127.0.0.1:3321")
                with phase("Installed HTTPS wallet bridge and certificate"):
                    check_bridge("https://127.0.0.1:2121", ssl.create_default_context(cafile=str(cert)))
                break
            except (OSError, ValueError):
                if time.monotonic() >= deadline:
                    raise
                time.sleep(1)
        if mac:
            quit_with_pending_consent(helper, process, decision, env)
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=6)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=5)
        if role.startswith("macos-") and data.is_dir() and not data.is_symlink():
            shutil.rmtree(data)
    print("Exact installed wallet opened recovery, returned to sign-in and passed HTTP and verified HTTPS.")


if __name__ == "__main__":
    try:
        role = os.environ["ROLE"]
        host(role)
        root = Path(os.environ["RUNNER_TEMP"]) / "qa-native"
        if sys.argv[1:] == ["prepare"]:
            with phase("Staged installer preparation"):
                prepare(root, role)
            if role.startswith("macos-"):
                with phase("Compile Mac accessibility witness"):
                    quiet(["/usr/bin/xcrun", "swiftc", Path(__file__).with_name("mac-qa-controls.swift"),
                           "-o", root / "mac-controls"])
        elif sys.argv[1:] == ["exercise"]:
            with phase("Installed customer journey"):
                exercise(root, role)
        else:
            raise CheckFailure("Unknown native QA operation")
    except CheckFailure as error:
        sys.exit("Native QA failed: " + str(error) + ".")
    except Exception:
        sys.exit("Native QA initialization failed.")
