"""Offline controls for the installed-app witness. All GPG keys below are temporary fixtures."""
import hashlib
import io
import json
import importlib.util
import os
import platform
from pathlib import Path
import subprocess
import tempfile
import unittest
import zipfile
from unittest.mock import Mock, patch


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


native = load("native-qa")
linux = load("linux-qa-trust")


class NativeQA(unittest.TestCase):
    def test_signed_but_unstapled_or_gatekeeper_rejected_dmg_stops_before_mount(self):
        for rejected, message in (("stapler", "Mac disk image stapled notarization ticket"),
                                  ("spctl", "Mac disk image Gatekeeper open assessment")):
            with self.subTest(rejected=rejected), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                (root / "config/src-tauri").mkdir(parents=True)
                (root / "config/src-tauri/tauri.conf.json").write_text(json.dumps({
                    "identifier": native.IDENTIFIER, "productName": "Peacock Wallet", "version": "0.9.11"}))
                (root / "candidate").mkdir()
                calls = []
                def command(args, **_kwargs):
                    calls.append([str(arg) for arg in args])
                    if any(rejected in str(arg) for arg in args[:2]):
                        raise subprocess.CalledProcessError(65, args)
                with patch.dict(os.environ, {"EXPECTED_APPLE_TEAM": "A1B2C3D4E5"}), \
                        patch.object(native, "quiet", side_effect=command), \
                        self.assertRaisesRegex(native.CheckFailure, message):
                    native.prepare(root, "macos-arm64")
                self.assertFalse(any("attach" in args for args in calls))
                self.assertFalse((root / "operator.age").exists())

    def test_local_or_cross_architecture_host_rejected(self):
        with patch.dict(os.environ, {}, clear=True), self.assertRaises(ValueError):
            native.host("linux-x86_64")
        with patch.dict(os.environ, {"GITHUB_ACTIONS": "true", "RUNNER_ENVIRONMENT": "github-hosted"}), \
                patch.object(native.platform, "system", return_value="Darwin"), \
                patch.object(native.platform, "machine", return_value="arm64"):
            native.host("macos-arm64")
            with self.assertRaises(ValueError):
                native.host("macos-x64")

    def test_application_environment_drops_credentials_and_injection(self):
        with patch.dict(os.environ, dict(CANDIDATE_IDENTITY="test", GH_TOKEN="test", GITHUB_ENV="test",
                                         RELEASE_GPG_IDENTITY="test", DYLD_INSERT_LIBRARIES="test",
                                         LD_PRELOAD="test", DISPLAY=":97"), clear=True):
            env = native.runtime_env(Path("/tmp/profile"), "linux-x86_64")
            self.assertNotIn("test", env.values())
            self.assertEqual(env["DISPLAY"], ":97")
            self.assertEqual(env["HOME"], "/tmp/profile")

    def test_codesign_requirement_is_literal_and_diagnostics_do_not_expose_argv(self):
        requirement = native.apple_requirement("A1B2C3D4E5")
        self.assertTrue(requirement.startswith("=anchor apple generic"))
        self.assertIn("certificate leaf[subject.OU]", requirement)
        with self.assertRaisesRegex(native.CheckFailure, "^Mac disk image verification$"):
            with native.phase("Mac disk image verification"):
                raise subprocess.CalledProcessError(1, ["private-path", "private-issuer"])

    @unittest.skipUnless(platform.system() == "Darwin", "Apple codesign parser")
    def test_system_codesign_parses_literal_requirement_and_rejects_other_team(self):
        # A platform-signed executable is already present on every disposable macOS host.
        flags = ["/usr/bin/codesign", "--verify", "--strict", "-R"]
        subprocess.run([*flags, "=anchor apple", "/bin/ls"], check=True, capture_output=True)
        rejected = subprocess.run([*flags, native.apple_requirement("A1B2C3D4E5"), "/bin/ls"], capture_output=True)
        self.assertNotEqual(rejected.returncode, 0)
        self.assertNotIn(b"invalid requirement specification", rejected.stderr.lower())

    def test_native_ui_failure_only_reports_the_control_and_public_phase(self):
        for code, report in [(15, "confirmation title missing"), (17, "Not now button missing"),
                             (1, "native control failed")]:
            failure = subprocess.CalledProcessError(code, ["private-path"], stderr=b"private context")
            with patch.object(native, "quiet", side_effect=failure), \
                    self.assertRaisesRegex(native.CheckFailure, f"^Mac wallet control not-now: {report}$"):
                native.wallet_control("private-path", "not-now", Mock(pid=123), {})

    def test_delayed_mac_registration_retries_before_any_ui_action_on_the_same_pid(self):
        process = Mock(pid=123)
        process.poll.return_value = None
        pending = subprocess.CalledProcessError(23, ["private-path"])
        with patch.object(native, "quiet", side_effect=[pending, None]) as probe, \
                patch.object(native.time, "sleep") as sleep:
            native.wallet_control("helper", "navigate", process, {})
        self.assertEqual(probe.call_count, 2)
        for observed in probe.call_args_list:
            self.assertEqual(observed.args, (["helper", "navigate", "123"],))
        sleep.assert_called_once()

    def test_missing_registration_exit_and_navigation_failures_remain_distinct(self):
        cases = [
            ("navigate", 23, None, "wallet process did not register with macOS"),
            ("navigate", 23, 1, "Wallet exited before macOS registered its process"),
            ("navigate", 24, 1, "Wallet exited during recovery navigation"),
            ("navigate", 24, None, "Restore wallet data file control missing"),
            ("navigate", 3, None, "wallet control did not activate"),
            ("navigate", 77, None, "Hosted accessibility permission unavailable"),
            ("connect", 23, None, "wallet process did not register with macOS"),
        ]
        for operation, code, exit_status, report in cases:
            with self.subTest(operation=operation, code=code, status=exit_status):
                process = Mock(pid=123)
                process.poll.return_value = exit_status
                with patch.object(native, "quiet", side_effect=subprocess.CalledProcessError(code, ["private-path"])) as probe, \
                        patch.object(native.time, "monotonic", side_effect=[10, 34]), \
                        patch.object(native.time, "sleep") as sleep, self.assertRaisesRegex(native.CheckFailure, report):
                    native.wallet_control("helper", operation, process, {})
                probe.assert_called_once()
                sleep.assert_not_called()

    def test_encrypted_handoff_contains_only_verified_dmg_and_bound_provenance(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "candidate").mkdir()
            installer = root / "candidate/user-wallet-macos-arm64.dmg"
            installer.write_bytes(b"exact disposable disk image")
            (installer.parent / "updater.tar.gz").write_bytes(b"unrelated payload")
            (root / "private-log").write_bytes(b"unrelated diagnostic")
            def fixture_key(name):
                key = root / name
                subprocess.run(["age-keygen", "-o", key], check=True, capture_output=True)
                return key, subprocess.check_output(["age-keygen", "-y", key], text=True).strip()
            key, recipient = fixture_key("fixture.key")
            wrong_key, _ = fixture_key("other.key")
            state = {"role": "macos-arm64", "source": "5" * 40, "sha256": native.read_hash(installer)}
            inputs = dict(CANDIDATE_RECIPIENT=recipient, STAGE_RUN="143", ARTIFACT_ID="321", ARCHIVE_DIGEST="6"*64,
                          GITHUB_RUN_ID="234", GITHUB_RUN_ATTEMPT="2", GITHUB_SHA="4"*40,
                          GITHUB_REPOSITORY="p2ppsr/peacock-wallet")
            with patch.dict(os.environ, inputs):
                native.seal_mac_handoff(root, installer, "0.9.10", state)
            ciphertext = root / "operator.age"
            self.assertTrue(ciphertext.read_bytes().startswith(b"age-encryption.org/v1"))
            self.assertNotIn(installer.read_bytes(), ciphertext.read_bytes())
            rejected = subprocess.run(["age", "-d", "-i", wrong_key, ciphertext], capture_output=True)
            self.assertNotEqual(rejected.returncode, 0)
            clear = subprocess.check_output(["age", "-d", "-i", key, ciphertext])
            with zipfile.ZipFile(io.BytesIO(clear)) as package:
                self.assertEqual(package.namelist(), [installer.name, "provenance.json"])
                self.assertEqual(package.read(installer.name), installer.read_bytes())
                self.assertEqual(json.loads(package.read("provenance.json")), {
                    "schema": 1, "repository": inputs["GITHUB_REPOSITORY"], "product": native.IDENTIFIER,
                    "role": state["role"], "version": "0.9.10", "source": state["source"],
                    "stage": {"run": "143", "artifact": "321", "archiveSha256": "6"*64},
                    "qa": {"run": "234", "attempt": "2", "verifier": "4"*40},
                    "installer": {"name": installer.name, "sha256": state["sha256"]},
                })
            ciphertext.unlink()
            with patch.dict(os.environ, inputs):
                with self.assertRaisesRegex(native.CheckFailure, "Installer changed"):
                    native.seal_mac_handoff(root, installer, "0.9.10", {**state, "sha256": "0"*64})
                with self.assertRaisesRegex(native.CheckFailure, "Expected one verified Mac installer"):
                    native.seal_mac_handoff(root, installer, "0.9.10", {**state, "role": "macos-x64"})
                installer.unlink()
                installer.symlink_to(root / "private-log")
                with self.assertRaisesRegex(native.CheckFailure, "Expected one verified Mac installer"):
                    native.seal_mac_handoff(root, installer, "0.9.10", state)
            self.assertFalse(ciphertext.exists())
            self.assertEqual(list(root.rglob("*.zip")), [])

    def test_mac_issuer_and_unsolicited_trust_are_rejected(self):
        self.assertIn('certificate leaf[subject.OU] = "A1B2C3D4E5"', native.apple_requirement("A1B2C3D4E5"))
        with self.assertRaises(ValueError):
            native.apple_requirement('A1B2C3D4E5" or true')
        phase = native.TrustDecision()
        with patch.object(native, "consent_windows", return_value={b"271"}), self.assertRaises(native.CheckFailure):
            native.require_quiet_mac(None, phase, {})
        phase.observe(io.BytesIO(b"Requesting macOS authorization for local HTTPS certificate trust.\n"))
        with patch.object(native, "consent_windows", return_value=set()), self.assertRaises(native.CheckFailure):
            native.require_quiet_mac(None, phase, {})

    def test_ordinary_mac_quit_checks_for_unsolicited_requests_before_and_after_exit(self):
        decision = native.TrustDecision()
        process = Mock()
        process.wait.return_value = 0
        with patch.object(native, "consent_windows", side_effect=[set(), set()]), \
                patch.object(native, "wallet_control") as control:
            native.ordinary_mac_quit(None, process, decision, {})
            control.assert_called_once_with(None, "quit", process, {})
            process.wait.assert_called_once_with(timeout=12)
        with patch.object(native, "consent_windows", side_effect=[set(), {b"78"}]), \
                patch.object(native, "wallet_control"), self.assertRaises(native.CheckFailure):
            native.ordinary_mac_quit(None, process, decision, {})

    def test_current_confirmation_copy_matches_the_signed_user_scoped_offer(self):
        explanation = "Some browser apps use HTTPS to reach this wallet on your Mac. Continue to let macOS trust this wallet’s local connection for your user account. Existing certificate restrictions will be kept."
        self.assertIn(explanation, (Path(__file__).parents[2] / "src-tauri/src/tls/macos_trust.rs").read_text())
        self.assertIn(explanation, Path(__file__).with_name("mac-qa-controls.swift").read_text())

    def test_current_user_trust_markers_are_not_discarded(self):
        for line in (b"macOS enabled this user's local HTTPS certificate.\n",
                     b"macOS did not enable user trust for local HTTPS: cancelled\n"):
            decision = native.TrustDecision()
            decision.observe(io.BytesIO(line))
            self.assertTrue(decision.completed.is_set())

    def test_os_trust_witness_distinguishes_rejection_from_invalid_evaluation(self):
        for code, expected in ((0, True), (61, False)):
            with patch.object(native.subprocess, "run", return_value=Mock(returncode=code)):
                self.assertEqual(native.mac_ssl_trusted("helper", Path("leaf.der"), {}), expected)
        for code in (1, 62, 77):
            with patch.object(native.subprocess, "run", return_value=Mock(returncode=code)), self.assertRaises(native.CheckFailure):
                native.mac_ssl_trusted("helper", Path("leaf.der"), {})

    def test_result_witness_rejects_unknown_dialogs_and_distinguishes_absence(self):
        for code, expected in ((0, "success"), (60, None), (63, "failure"), (64, "preserved")):
            with patch.object(native.subprocess, "run", return_value=Mock(returncode=code)):
                self.assertEqual(native.mac_connection_result("helper", Mock(pid=123), {}), expected)
        with patch.object(native.subprocess, "run", return_value=Mock(returncode=65)), self.assertRaises(native.CheckFailure):
            native.mac_connection_result("helper", Mock(pid=123), {})

    def test_os_trust_witness_must_be_the_exact_served_leaf(self):
        with tempfile.TemporaryDirectory() as temp:
            pem = Path(temp) / "leaf.pem"
            pem.write_text("fixture PEM read through the mocked standard decoder")
            with patch.object(native.ssl, "PEM_cert_to_DER_cert", return_value=b"served"):
                pem.with_suffix(".der").write_bytes(b"served")
                native.require_served_leaf(pem)
                pem.with_suffix(".der").write_bytes(b"different")
                with self.assertRaisesRegex(native.CheckFailure, "does not match"):
                    native.require_served_leaf(pem)

    def test_trust_helper_timeout_cannot_count_as_untrusted(self):
        with patch.object(native.subprocess, "run", side_effect=subprocess.TimeoutExpired("helper", 12)), \
                self.assertRaises(subprocess.TimeoutExpired):
            native.mac_ssl_trusted("helper", Path("leaf.der"), {})

    def test_completed_user_trust_requires_actual_os_trust_bridges_and_clean_quit(self):
        for route, expected in (("system", "quit"), ("app-menu", "app-quit"), ("tray", "tray-quit")):
            process = Mock(pid=123)
            process.poll.return_value = None
            process.wait.return_value = 0
            with self.subTest(route=route), \
                    patch.object(native, "consent_windows", return_value=set()), \
                    patch.object(native, "require_served_leaf"), \
                    patch.object(native, "read_hash", return_value="same"), \
                    patch.object(native, "mac_ssl_trusted", side_effect=[False, False, True]), \
                    patch.object(native, "mac_connection_result", side_effect=[None, "success"]), \
                    patch.object(native.ssl, "create_default_context", return_value="exact-leaf-context"), \
                    patch.object(native, "check_bridge") as bridge, \
                    patch.object(native, "wallet_control") as control:
                self.assertEqual(native.explicit_mac_request(None, process, native.TrustDecision(), {}, route, Path("leaf.pem")), "completed")
            self.assertEqual([c.args[1] for c in control.call_args_list],
                             ["connect", "not-now", "connect", "confirm", "dismiss-result", expected])
            self.assertEqual(bridge.call_args_list[0].args, ("http://127.0.0.1:3321",))
            self.assertEqual(bridge.call_args_list[1].args, ("https://127.0.0.1:2121", "exact-leaf-context"))
            process.wait.assert_called_once_with(timeout=12)

    def test_decline_cannot_change_certificate_enable_trust_or_open_result(self):
        cases = [(["before", "der", "after", "der"], [False], None),
                 (["same"] * 4, [False, True], None),
                 (["same"] * 4, [False, False], "success")]
        for hashes, trusted, result in cases:
            process = Mock(pid=123)
            process.poll.return_value = None
            with self.subTest(hashes=hashes, trusted=trusted, result=result), \
                    patch.object(native, "consent_windows", return_value=set()), \
                    patch.object(native, "require_served_leaf"), \
                    patch.object(native, "read_hash", side_effect=hashes), \
                    patch.object(native, "mac_ssl_trusted", side_effect=trusted), \
                    patch.object(native, "mac_connection_result", return_value=result), \
                    patch.object(native, "wallet_control") as control, self.assertRaises(native.CheckFailure):
                native.explicit_mac_request(None, process, native.TrustDecision(), {}, "system", Path("leaf.pem"))
            self.assertEqual([c.args[1] for c in control.call_args_list], ["connect", "not-now"])

    def test_failed_preserved_and_false_success_results_cannot_pass(self):
        for result in ("failure", "preserved", "success"):
            process = Mock(pid=123)
            process.poll.return_value = None
            with self.subTest(result=result), \
                    patch.object(native, "consent_windows", return_value=set()), \
                    patch.object(native, "require_served_leaf"), \
                    patch.object(native, "read_hash", return_value="same"), \
                    patch.object(native, "mac_ssl_trusted", return_value=False), \
                    patch.object(native, "mac_connection_result", side_effect=[None, result]), \
                    patch.object(native, "wallet_control") as control, self.assertRaises(native.CheckFailure):
                native.explicit_mac_request(None, process, native.TrustDecision(), {}, "system", Path("leaf.pem"))
            self.assertNotIn("quit", [c.args[1] for c in control.call_args_list])

    def test_unknown_or_absent_outcome_cannot_succeed(self):
        process = Mock(pid=123)
        process.poll.return_value = None
        with patch.object(native, "consent_windows", return_value=set()), \
                patch.object(native, "require_served_leaf"), \
                patch.object(native, "read_hash", return_value="same"), \
                patch.object(native, "mac_ssl_trusted", return_value=False), \
                patch.object(native, "mac_connection_result", return_value=None), \
                patch.object(native.time, "monotonic", side_effect=[0, 31]), \
                patch.object(native, "wallet_control"), self.assertRaisesRegex(native.CheckFailure, "not observed"):
            native.explicit_mac_request(None, process, native.TrustDecision(), {}, "system", Path("leaf.pem"))

    def test_real_completion_between_window_detection_and_quit_uses_completed_path(self):
        process = Mock(pid=123)
        process.poll.return_value = None
        process.wait.return_value = 0
        with patch.object(native, "consent_windows", side_effect=[set(), set(), {b"19"}, set()]), \
                patch.object(native, "require_served_leaf"), \
                patch.object(native, "read_hash", return_value="same"), \
                patch.object(native, "mac_ssl_trusted", side_effect=[False, False, True]), \
                patch.object(native, "mac_connection_result", side_effect=[None, None, "success"]), \
                patch.object(native.ssl, "create_default_context"), \
                patch.object(native, "check_bridge"), \
                patch.object(native, "wallet_control") as control:
            self.assertEqual(native.explicit_mac_request(None, process, native.TrustDecision(), {}, "system", Path("leaf.pem")), "completed")
        self.assertNotIn("quit-guidance", [c.args[1] for c in control.call_args_list])

    def test_pending_completion_needs_os_trust_and_clean_exit_not_disappearance(self):
        for trusted in (False, True):
            process = Mock(pid=123)
            process.poll.return_value = None
            process.wait.return_value = 0
            decision = native.TrustDecision()
            def control(_helper, operation, _process, _env):
                if operation == "quit-guidance":
                    decision.completed.set()
                    raise native.CheckFailure("no longer pending")
            with self.subTest(trusted=trusted), \
                    patch.object(native, "consent_windows", side_effect=[set(), set(), {b"19"}, set()]), \
                    patch.object(native, "require_served_leaf"), \
                    patch.object(native, "read_hash", return_value="same"), \
                    patch.object(native, "mac_ssl_trusted", side_effect=[False, False, trusted]), \
                    patch.object(native, "mac_connection_result", return_value=None), \
                    patch.object(native, "wallet_control", side_effect=control):
                if trusted:
                    self.assertEqual(native.explicit_mac_request(None, process, decision, {}, "system", Path("leaf.pem")), "completed-after-pending")
                else:
                    with self.assertRaises(native.CheckFailure):
                        native.explicit_mac_request(None, process, decision, {}, "system", Path("leaf.pem"))

    def test_completion_immediately_after_guidance_also_checks_real_trust(self):
        process = Mock(pid=123)
        process.poll.return_value = None
        process.wait.return_value = 0
        decision = native.TrustDecision()
        def control(_helper, operation, _process, _env):
            if operation == "quit-guidance":
                decision.completed.set()
        with patch.object(native, "consent_windows", side_effect=[set(), set(), {b"19"}, set()]), \
                patch.object(native, "require_served_leaf"), \
                patch.object(native, "read_hash", return_value="same"), \
                patch.object(native, "mac_ssl_trusted", side_effect=[False, False, True]), \
                patch.object(native, "mac_connection_result", return_value=None), \
                patch.object(native, "wallet_control", side_effect=control):
            self.assertEqual(native.explicit_mac_request(None, process, decision, {}, "system", Path("leaf.pem")), "completed-after-pending")

    def test_explicit_user_action_and_deferred_quit_routes(self):
        for route, expected in (("system", "quit"), ("app-menu", "app-quit"), ("tray", "tray-quit")):
            with self.subTest(route):
                decision = native.TrustDecision()
                process = Mock()
                process.poll.return_value = None
                calls = []
                def control(_helper, action, _process, _env):
                    calls.append(action)
                    if action == "confirm":
                        decision.requested.set()
                    if action in ("quit", "app-quit", "tray-quit"):
                        decision.quit_deferred.set()
                with patch.object(native, "consent_windows", side_effect=[set(), set(), {b"19"}, {b"19"}]), \
                        patch.object(native, "require_served_leaf"), \
                    patch.object(native, "read_hash", return_value="same"), \
                        patch.object(native, "mac_ssl_trusted", return_value=False), \
                        patch.object(native, "mac_connection_result", return_value=None), \
                        patch.object(native, "wallet_control", side_effect=control):
                    self.assertEqual(native.explicit_mac_request(None, process, decision, {}, route, Path("leaf.pem")), "pending")
                self.assertEqual(calls, ["connect", "not-now", "connect", "confirm", expected, "quit-guidance"])
                process.terminate.assert_not_called()

    def test_completed_decision_and_platform_dialog_replacement_cannot_pass_as_pending(self):
        for completed in (False, True):
            with self.subTest(completed):
                decision = native.TrustDecision()
                process = Mock()
                process.poll.return_value = None
                def control(_helper, action, _process, _env):
                    if action == "confirm":
                        decision.requested.set()
                    if action in ("quit", "app-quit", "tray-quit"):
                        decision.quit_deferred.set()
                    if action == "quit-guidance" and completed:
                        decision.completed.set()
                with patch.object(native, "consent_windows", side_effect=[set(), set(), {b"19"}, {b"20"}]), \
                        patch.object(native, "require_served_leaf"), \
                    patch.object(native, "read_hash", return_value="same"), \
                        patch.object(native, "mac_ssl_trusted", return_value=False), \
                        patch.object(native, "mac_connection_result", return_value=None), \
                        patch.object(native, "wallet_control", side_effect=control), self.assertRaises(native.CheckFailure):
                    native.explicit_mac_request(None, process, decision, {}, "system", Path("leaf.pem"))

    def test_signed_checksum_binds_exact_product_filename_and_contents(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / linux.NAME).write_bytes(b"fixture")
            digest = hashlib.sha256(b"fixture").hexdigest()
            sums = root / "SHA256SUMS"
            sums.write_text(f"{digest}  {linux.NAME}\n")
            linux.verify_checksum(root)
            for invalid in (f"{digest}  other-wallet.AppImage\n", f"{digest}  {linux.NAME}\nextra\n",
                            f"{'0' * 64}  {linux.NAME}\n"):
                sums.write_text(invalid)
                with self.assertRaises(ValueError):
                    linux.verify_checksum(root)

    def test_public_only_keyring_real_signatures_and_tamper(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source, public = root / "source", root / "public"
            for directory in (source, public):
                directory.mkdir(mode=0o700)
            def issue(*args):
                return linux.gpg(source, "--pinentry-mode", "loopback", "--passphrase", "", *args)
            issue("--quick-generate-key", "Unfunded QA fixture <qa@example.invalid>", "ed25519", "cert", "0")
            def fingerprints():
                return [row.split(":")[9] for row in linux.gpg(source, "--with-colons", "--list-keys")
                        .decode().splitlines() if row.startswith("fpr:")]
            primary = fingerprints()[0]
            issue("--quick-add-key", primary, "ed25519", "sign", "0")
            subkey = fingerprints()[1]
            linux.gpg(public, "--import", data=linux.gpg(source, "--export", primary))
            self.assertFalse(linux.gpg(public, "--with-colons", "--list-secret-keys"))
            data = root / "payload"
            data.write_bytes(b"disposable installer bytes")
            issue("--armor", "--detach-sign", "--local-user", subkey + "!", str(data))
            with patch.object(linux, "PRIMARY", primary), patch.object(linux, "SIGNER", subkey):
                exported = issue("--armor", "--export-secret-keys", primary).decode()
                with patch.dict(os.environ, {"RELEASE_GPG_IDENTITY": exported}):
                    linux.export_public(root)
                    self.assertNotIn("RELEASE_GPG_IDENTITY", os.environ)
                candidate = root / "candidate"
                candidate.mkdir()
                (candidate / linux.NAME).write_bytes(b"fixture")
                (candidate / "SHA256SUMS").write_text(hashlib.sha256(b"fixture").hexdigest() + "  " + linux.NAME + "\n")
                for filename in (linux.NAME, "SHA256SUMS"):
                    issue("--armor", "--detach-sign", "--local-user", subkey + "!", str(candidate / filename))
                def prior_fixture(directory):
                    for filename in ("SHA256SUMS", "SHA256SUMS.asc"):
                        (directory / filename).write_bytes((candidate / filename).read_bytes())
                with patch.object(linux, "check_previous", side_effect=prior_fixture):
                    linux.verify_public_key(root, (root / "verification-cert.pgp").read_bytes(), prior=True)
                linux.verify_public_key(root, (root / "verification-cert.pgp").read_bytes())
                linux.verify(public, data)
                with patch.object(linux, "SIGNER", primary), self.assertRaises(ValueError):
                    linux.verify(public, data)
                data.write_bytes(b"replaced")
                with self.assertRaises(subprocess.CalledProcessError):
                    linux.verify(public, data)


if __name__ == "__main__":
    unittest.main()
