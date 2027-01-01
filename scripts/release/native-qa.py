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
import tempfile
import threading
import time
import urllib.request
import zipfile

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


def seal_mac_handoff(root, installer, version, state):
    role = state["role"]
    require(role in ("macos-arm64", "macos-x64")
            and installer == root / "candidate" / f"user-wallet-{role}.dmg"
            and installer.is_file() and not installer.is_symlink(), "Expected one verified Mac installer")
    recipient = os.environ["CANDIDATE_RECIPIENT"]
    require(re.fullmatch(r"age1[0-9a-z]{58}", recipient), "Operator recipient unavailable")
    provenance = {
        "schema": 1, "repository": os.environ["GITHUB_REPOSITORY"], "product": IDENTIFIER,
        "version": version, "source": state["source"], "role": role,
        "stage": {"run": os.environ["STAGE_RUN"], "artifact": os.environ["ARTIFACT_ID"],
                  "archiveSha256": os.environ["ARCHIVE_DIGEST"]},
        "qa": {"run": os.environ["GITHUB_RUN_ID"], "attempt": os.environ["GITHUB_RUN_ATTEMPT"],
               "verifier": os.environ["GITHUB_SHA"]},
        "installer": {"name": installer.name, "sha256": state["sha256"]},
    }
    with tempfile.TemporaryDirectory(dir=root) as temp:
        archive = Path(temp) / "handoff.zip"
        with zipfile.ZipFile(archive, "x", compression=zipfile.ZIP_STORED) as package:
            digest = hashlib.sha256()
            with installer.open("rb") as source, package.open(installer.name, "w") as dest:
                for chunk in iter(lambda: source.read(1024 * 1024), b""):
                    dest.write(chunk)
                    digest.update(chunk)
            require(digest.hexdigest() == state["sha256"], "Installer changed after verification")
            package.writestr("provenance.json", json.dumps(provenance))
        ciphertext = Path(temp) / "operator.age"
        quiet(["age", "--encrypt", "--recipient", recipient, "--output", ciphertext, archive])
        ciphertext.rename(root / "operator.age")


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
        with phase("Mac disk image stapled notarization ticket"):
            quiet(["/usr/bin/xcrun", "stapler", "validate", dmg])
        with phase("Mac disk image Gatekeeper open assessment"):
            quiet(["/usr/sbin/spctl", "--assess", "--type", "open", "--context", "context:primary-signature", dmg])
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
    if os.environ.get("MAC_HANDOFF_REQUESTED") == "true":
        with phase("Encrypt exact verified Mac installer for its operator"):
            seal_mac_handoff(root, installer, config["version"], state)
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
    """Record known phase markers and discard native output as it is read."""
    def __init__(self):
        self.requested = threading.Event()
        self.completed = threading.Event()
        self.quit_deferred = threading.Event()

    def observe(self, pipe):
        for line in iter(lambda: pipe.readline(4096), b""):
            if b"Requesting macOS authorization for local HTTPS certificate trust." in line:
                self.requested.set()
            elif b"Waiting for the macOS certificate decision before quitting." in line:
                self.quit_deferred.set()
            elif (b"macOS authorized the local HTTPS certificate." in line or
                  b"macOS did not enable system trust for local HTTPS:" in line or
                  b"macOS enabled this user's local HTTPS certificate." in line or
                  b"macOS did not enable user trust for local HTTPS:" in line):
                self.completed.set()


def consent_windows(helper, env):
    report = subprocess.check_output([helper, "consent-windows"], env=env, timeout=7, stderr=subprocess.DEVNULL)
    return {value for value in report.splitlines() if value.isdigit()}


def require_quiet_mac(helper, decision, env):
    require(not decision.requested.is_set() and not decision.completed.is_set(),
            "Wallet initiated authorization before a user requested a secure connection")
    require(not consent_windows(helper, env), "Unexpected native authorization window")


# The native helper emits only numeric phase codes. Never print application output or argv.
CONTROL_FAILURES = {
    3: "wallet control did not activate",
    10: "menu bar unavailable", 11: "wallet menu missing", 12: "wallet menu did not open",
    13: "menu item missing", 14: "menu item did not activate",
    15: "confirmation title missing", 16: "confirmation explanation missing",
    17: "Not now button missing", 18: "Continue button missing",
    19: "confirmation button did not activate", 20: "confirmation stayed open",
    21: "pending Quit title missing", 22: "pending Quit explanation missing",
    23: "wallet process did not register with macOS",
    24: "Restore wallet data file control missing", 25: "Restore portable wallet data page missing",
    26: "Back to sign in control missing", 27: "sign-in page did not return",
}


def wallet_control(helper, operation, process, env):
    deadline = time.monotonic() + 24
    while True:
        try:
            quiet([helper, operation, str(process.pid)], env=env)
            return
        except subprocess.CalledProcessError as error:
            # AppKit can register the exact child after Popen returns. This status is
            # emitted before any UI action, so even the first Restore press runs once.
            if operation == "navigate" and process.poll() is not None:
                raise CheckFailure("Wallet exited before macOS registered its process" if error.returncode == 23
                                   else "Wallet exited during recovery navigation") from None
            if operation == "navigate" and error.returncode == 23 and time.monotonic() < deadline:
                time.sleep(0.2)
                continue
            if error.returncode == 77:
                raise CheckFailure("Hosted accessibility permission unavailable") from None
            failure = CONTROL_FAILURES.get(error.returncode, "native control failed")
            raise CheckFailure(f"Mac wallet control {operation}: {failure}") from None


def ordinary_mac_quit(helper, process, decision, env):
    require_quiet_mac(helper, decision, env)
    with phase("Normal wallet quit without authorization"):
        wallet_control(helper, "quit", process, env)
        require(process.wait(timeout=12) == 0, "Normal wallet quit failed")
    require_quiet_mac(helper, decision, env)


def mac_ssl_trusted(helper, certificate, env):
    result = subprocess.run([helper, "ssl-trust", str(certificate)], env=env, timeout=12,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    require(result.returncode in (0, 61), "Default macOS SSL trust evaluation failed")
    return result.returncode == 0


def mac_connection_result(helper, process, env):
    result = subprocess.run([helper, "connection-result", str(process.pid)], env=env, timeout=7,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    require(result.returncode in (0, 60, 63, 64), "Secure connection result was not recognized")
    return {0: "success", 60: None, 63: "failure", 64: "preserved"}[result.returncode]


def require_served_leaf(certificate):
    require(ssl.PEM_cert_to_DER_cert(certificate.read_text()) == certificate.with_suffix(".der").read_bytes(),
            "SSL trust witness does not match the served certificate")


def explicit_mac_request(helper, process, decision, env, route, certificate):
    operations = {"system": "quit", "tray": "tray-quit", "app-menu": "app-quit"}
    require(route in operations, "Unknown Mac quit route")
    require_served_leaf(certificate)
    original = (read_hash(certificate), read_hash(certificate.with_suffix(".der")))
    require_quiet_mac(helper, decision, env)
    require(not mac_ssl_trusted(helper, certificate.with_suffix(".der"), env),
            "Fresh certificate was already trusted before the user choice")
    wallet_control(helper, "connect", process, env)
    wallet_control(helper, "not-now", process, env)
    require_quiet_mac(helper, decision, env)
    require(original == (read_hash(certificate), read_hash(certificate.with_suffix(".der"))),
            "Declining secure access changed the wallet certificate")
    require(not mac_ssl_trusted(helper, certificate.with_suffix(".der"), env),
            "Declining secure access enabled macOS SSL trust")
    require(mac_connection_result(helper, process, env) is None,
            "Declining secure access started a trust result")
    wallet_control(helper, "connect", process, env)
    wallet_control(helper, "confirm", process, env)
    def complete(result):
        require(result == "success", "Wallet did not enable the requested user SSL trust")
        require(mac_ssl_trusted(helper, certificate.with_suffix(".der"), env),
                "Wallet reported success without default macOS SSL trust")
        require(not consent_windows(helper, env), "Unexpected authorization remained after success")
        require(original == (read_hash(certificate), read_hash(certificate.with_suffix(".der"))),
                "Enabling secure access changed the wallet certificate")
        check_bridge("http://127.0.0.1:3321")
        check_bridge("https://127.0.0.1:2121", ssl.create_default_context(cafile=str(certificate)))
        wallet_control(helper, "dismiss-result", process, env)
        wallet_control(helper, operations[route], process, env)
        require(process.wait(timeout=12) == 0, "Wallet did not quit after completed trust")
        return "completed"

    deadline = time.monotonic() + 30
    while True:
        require(process.poll() is None, "Wallet closed during explicit authorization")
        result = mac_connection_result(helper, process, env)
        if result is not None:
            return complete(result)
        windows = consent_windows(helper, env)
        if windows:
            # Recheck the actual result immediately before exercising a pending
            # decision. User-domain trust may finish without an admin prompt.
            result = mac_connection_result(helper, process, env)
            if result is not None:
                return complete(result)
            if decision.completed.is_set():
                require(time.monotonic() < deadline, "Completed trust result was not observed")
                time.sleep(0.25)
                continue
            decision.requested.set()
            break
        require(time.monotonic() < deadline, "Explicit user trust result or pending decision was not observed")
        time.sleep(0.25)
    wallet_control(helper, operations[route], process, env)
    def completed_after_pending():
        require(mac_ssl_trusted(helper, certificate.with_suffix(".der"), env),
                "Completed pending decision did not enable default macOS SSL trust")
        require(original == (read_hash(certificate), read_hash(certificate.with_suffix(".der"))),
                "Completing the pending decision changed the wallet certificate")
        require(not consent_windows(helper, env), "Completed decision left an authorization window")
        require(process.wait(timeout=12) == 0, "Wallet did not quit after its pending decision completed")
        return "completed-after-pending"

    try:
        wallet_control(helper, "quit-guidance", process, env)
    except CheckFailure:
        # The person may finish the genuine platform decision after Quit was
        # queued. A disappeared window alone is never evidence of success.
        if decision.completed.is_set():
            return completed_after_pending()
        raise
    if decision.completed.is_set():
        return completed_after_pending()
    pending = decision.quit_deferred.wait(timeout=2) and process.poll() is None and not decision.completed.is_set()
    same_window = bool(windows.intersection(consent_windows(helper, env)))
    if decision.completed.is_set():
        return completed_after_pending()
    require(pending, "Wallet did not defer quit")
    require(same_window, "Original macOS authorization no longer pending")
    return "pending"


def exercise(root, role, *, explicit=False):
    installed = root / "installed"
    state = json.loads((root / "verified.json").read_text())
    require(state["role"] == role and state["source"] == os.environ["RELEASE_SOURCE"], "Wrong installation")
    binary = (installed / state["executable"]).resolve()
    require(binary.is_relative_to(installed) and binary.is_file(), "Missing approved executable")
    require(not (root / "candidate").exists() and not (root / "config").exists(), "Decrypted inputs remain")
    for port in (3301, 3321, 2121):
        with phase("Local wallet bridge ports already in use"), socket.socket() as sock:
            if explicit:
                # TIME_WAIT may outlive the verified app after a clean first quit.
                with socket.socket() as probe:
                    require(probe.connect_ex(("127.0.0.1", port)) != 0, "Earlier wallet bridge still running")
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("127.0.0.1", port))
    if role == "linux-x86_64":
        home = root / "profile"
        home.mkdir(mode=0o700)
        data = home / ".local/share" / IDENTIFIER
    else:
        home = Path.home()
        data = home / "Library/Application Support" / IDENTIFIER
    cert = data / "certificates/metanet-localhost.pem"
    checkpoint = root / "clean-quit.json"
    if explicit:
        require(role.startswith("macos-") and checkpoint.is_file(), "Missing qualified Mac first launch")
        prior = json.loads(checkpoint.read_text())
        require(prior == {"candidate": state, "certificate": read_hash(cert)}, "Returning Mac profile changed")
    else:
        require(not data.exists(), "Disposable profile must be empty")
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
        if mac:
            wallet_control(helper, "navigate", process, env)
            require_quiet_mac(helper, decision, env)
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
        if explicit:
            outcome = explicit_mac_request(helper, process, decision, env, os.environ["MAC_QA_QUIT_ROUTE"], cert)
            if outcome == "completed":
                print("Not now kept the certificate and default SSL trust unchanged. Explicit Continue "
                      "enabled default user SSL trust, both bridges worked and the wallet quit cleanly.")
            elif outcome == "completed-after-pending":
                print("Not now kept the certificate and default SSL trust unchanged. The genuine pending "
                      "decision completed after Quit; default macOS SSL trust passed and the wallet exited cleanly.")
            else:
                print("The wallet requested authorization only after the menu action, stayed open on Quit "
                      "and showed the instruction to finish or cancel. Actual trust and the person's decision "
                      "remain unwitnessed; the original macOS authorization is still pending.")
        elif mac:
            ordinary_mac_quit(helper, process, decision, env)
            checkpoint.write_text(json.dumps({"candidate": state, "certificate": read_hash(cert)}))
            print("Fresh Mac launch, recovery, both bridges and normal quit passed without authorization.")
        else:
            print("Exact installed wallet opened recovery, returned to sign-in and passed HTTP and verified HTTPS.")
    finally:
        # An unresolved Apple dialog belongs to the person at the keyboard. Do not send a
        # termination signal to simulate their decision. The dedicated hosted VM is discarded.
        pending = mac and decision.requested.is_set() and not decision.completed.is_set()
        if process.poll() is None and not pending and not explicit:
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=6)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=5)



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
        elif sys.argv[1:] == ["explicit-https"] and role.startswith("macos-"):
            with phase("Explicit Mac local HTTPS journey"):
                exercise(root, role, explicit=True)
        else:
            raise CheckFailure("Unknown native QA operation")
    except CheckFailure as error:
        sys.exit("Native QA failed: " + str(error) + ".")
    except Exception:
        sys.exit("Native QA initialization failed.")
