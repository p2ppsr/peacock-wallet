"""Offline controls for the installed-app witness. All GPG keys below are temporary fixtures."""
import hashlib
import io
import importlib.util
import os
import platform
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


native = load("native-qa")
linux = load("linux-qa-trust")


class NativeQA(unittest.TestCase):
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

    def test_mac_issuer_and_consent_are_independent_of_a_visible_window(self):
        self.assertIn('certificate leaf[subject.OU] = "A1B2C3D4E5"', native.apple_requirement("A1B2C3D4E5"))
        with self.assertRaises(ValueError):
            native.apple_requirement('A1B2C3D4E5" or true')
        phase = native.TrustDecision()
        with patch.object(native, "consent_windows", return_value={b"271"}), self.assertRaises(ValueError):
            native.quit_with_pending_consent(None, None, phase, {})
        phase.observe(io.BytesIO(b"Requesting macOS authorization for local HTTPS certificate trust.\n"))
        self.assertTrue(phase.requested.is_set())
        self.assertFalse(phase.completed.is_set())
        phase.observe(io.BytesIO(b"macOS did not enable system trust for local HTTPS: cancelled\n"))
        with patch.object(native, "consent_windows", return_value={b"271"}), self.assertRaises(ValueError):
            native.quit_with_pending_consent(None, None, phase, {})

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
