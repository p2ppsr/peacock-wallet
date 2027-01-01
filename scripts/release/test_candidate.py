import copy
import json
import os
import re
from pathlib import Path
import subprocess
import tempfile
import unittest
import warnings
from unittest.mock import patch
from zipfile import ZipFile

import candidate as control
from package import preserve
from publish import latest_is_approved, require_stable_candidate, stable_version_floor, validate_assets


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.source = "4" * 40
        self.digest = "3" * 64
        self.run = dict(id=10, path=control.STAGE, event="push", head_sha=self.source, head_branch="master",
                        status="completed", conclusion="success", repository=dict(full_name=control.REPO, id=6),
                        head_repository=dict(full_name=control.REPO))
        self.artifact = dict(id=24, name="candidate-windows-unsigned", digest="sha256:" + self.digest, expired=False,
             workflow_run=dict(id=10, repository_id=6, head_repository_id=6, head_branch="master", head_sha=self.source))

    def verify(self, run, artifact):
        control.check_provenance("windows-unsigned", run, artifact, self.source, "10", "24", self.digest)

    def test_approved_source_and_artifact(self):
        self.verify(self.run, self.artifact)
        for field, wrong in (("id", 11), ("path", control.SIGN), ("event", "pull_request"), ("head_sha", "a"*40),
                             ("head_branch", "other"), ("conclusion", "skipped"), ("status", "queued"),
                             ("head_repository", dict(full_name="another/product"))):
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.verify({**self.run, field: wrong}, self.artifact)
        for field, wrong in (("id", 23), ("expired", True), ("digest", "sha256:" + "a" * 64),
                             ("name", "candidate-windows-signed")):
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.verify(self.run, {**self.artifact, field: wrong})
        for field in ("id", "head_repository_id", "repository_id", "head_sha", "head_branch"):
            artifact = copy.deepcopy(self.artifact)
            artifact["workflow_run"][field] = "wrong"
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.verify(self.run, artifact)

    def test_partial_rerun_reuses_only_its_actual_successful_producer(self):
        run = {**self.run, "run_attempt": 2}
        artifact = {**self.artifact, "created_at": "2026-04-01T03:27:00Z"}
        job = dict(name="Stage windows-unsigned", status="completed", conclusion="success", run_id=10,
                   head_sha=self.source, started_at="2026-04-01T03:20:00Z", completed_at="2026-04-01T03:28:00Z")
        role = "windows-unsigned"
        with patch.object(control, "run_json", return_value=dict(total_count=1, jobs=[job])) as api:
            control.check_producer(role, "1", run, artifact)
            api.assert_called_once_with("/actions/runs/10/attempts/1/jobs?per_page=100")
        for wrong in ({"name":"Stage linux-x86_64"}, {"conclusion":"failure"}, {"head_sha":"b"*40},
                      {"started_at":"2026-04-01T04:00:00Z"}, {"completed_at":"2026-04-01T03:22:00Z"}):
            with patch.object(control, "run_json", return_value=dict(total_count=1, jobs=[{**job, **wrong}])), self.assertRaises(ValueError):
                control.check_producer(role, "1", run, artifact)
        with self.assertRaises(ValueError):
            control.check_producer(role, "3", run, artifact)

    def test_source_is_reachable_from_current_trusted_default_branch(self):
        branch = "8"*40
        with patch.dict(os.environ, {"GITHUB_SHA": branch}), patch.object(control, "run_json",
                side_effect=[self.run, {"merge_base_commit": {"sha": self.source}}]):
            self.assertEqual(control.source_for_stage("10"), self.source)
        with patch.dict(os.environ, {"GITHUB_SHA": branch}), patch.object(control, "run_json",
                side_effect=[self.run, {"merge_base_commit": {"sha": "9"*40}}]), self.assertRaises(ValueError):
            control.source_for_stage("10")

    def test_successful_signing_run_is_reused(self):
        title = "Sign Peacock unsigned artifact 24 from stage 10"
        with patch.object(control, "run_json", return_value={"created_at": "2026-04-01T00:00:00Z"}):
            for previous, accepted in ((title, False), (title + "0", True)):
                pages = [{"workflow_runs": [{"display_title": previous, "id": 35, "status": "completed", "conclusion": "success"}]}]
                with patch("subprocess.check_output", return_value=json.dumps(pages).encode()):
                    if accepted:
                        control.check_already_signed("10", "24")
                    else:
                        with self.assertRaises(ValueError):
                            control.check_already_signed("10", "24")

    def test_failed_signing_is_not_repeated_without_specific_reconciled_runs(self):
        run = dict(display_title="Sign Peacock unsigned artifact 24 from stage 10", id=33, run_attempt=1,
                   status="completed", conclusion="failure")
        step = dict(name="Authenticode sign approved MSI and NSIS", conclusion="failure", started_at="2026-04-01")
        for value, allowed in (("", False), ("77", False), ("33", True)):
            with patch("subprocess.check_output", return_value=json.dumps([{"workflow_runs":[run]}]).encode()), patch.object(
                    control, "run_json", side_effect=[{"created_at":"2026-04-01T00:00:00Z"}, {"jobs":[{"steps":[step]}]}]):
                if allowed:
                    control.check_already_signed("10", "24", value)
                else:
                    with self.assertRaises(ValueError):
                        control.check_already_signed("10", "24", value)

    def test_public_stage_only_uploads_encrypted_files_and_protected_roles_stay_separate(self):
        workflows = Path(".github/workflows")
        stage = (workflows/"release.yml").read_text()
        signing = (workflows/"sign-qualified-windows.yml").read_text()
        promotion = (workflows/"promote-release.yml").read_text()
        for forbidden in ("contents: write", "id-token: write", "gh release", "tauri-apps/tauri-action",
                          "Azure/login", "CANDIDATE_IDENTITY", "DIGICERT"):
            self.assertNotIn(forbidden, stage)
        self.assertEqual(stage.count("uses: actions/upload-artifact@"), stage.count("path: candidate.age"))
        self.assertEqual(signing.count("uses: actions/upload-artifact@"), signing.count("path: candidate.age"))
        self.assertIn("environment: windows-signing", signing)
        self.assertIn("environment: release-promotion", promotion)
        self.assertNotIn("contents: write", signing)
        self.assertNotIn("id-token: write", promotion)
        ordered = ["fetch windows-unsigned", "--check-config", "Azure/login@", "Azure/artifact-signing-action@",
                   "verify-windows.ps1", "signer sign", "verify-updater-artifacts.mjs", "seal windows-signed"]
        self.assertEqual([signing.index(item) for item in ordered], sorted(signing.index(item) for item in ordered))

    def test_stage_requires_same_commit_full_validation_before_signing(self):
        workflows = Path(".github/workflows")
        stage = (workflows / "release.yml").read_text()
        validation = (workflows / "validate.yml").read_text()

        def job(name):
            match = re.search(r"^  " + re.escape(name) + r":\n(.*?)(?=^  [a-z][a-z0-9-]*:|\Z)",
                              stage, re.MULTILINE | re.DOTALL)
            self.assertIsNotNone(match, "Missing staging job: " + name)
            return match.group(1)

        quality = job("quality")
        self.assertIn("uses: ./.github/workflows/validate.yml", quality)
        self.assertIn("github.ref == 'refs/heads/master'", quality)
        self.assertNotIn("secrets: inherit", quality)
        # A local reusable workflow uses the caller's source; do not select a
        # different branch, weaker job or successful run from another commit.
        self.assertNotRegex(quality, r"(?m)^    (with|steps):")
        self.assertIn("  workflow_call:", validation)
        self.assertIn("  web:", validation)
        self.assertIn("  native:", validation)
        for required in ("npm run lint", "npm test", "npm run test:security", "npm run test:marketing-site",
                         "npm run build", "cargo check --locked", "cargo test --locked"):
            self.assertIn(required, validation)
        self.assertIn("needs: quality", job("prepare-release"))
        self.assertNotIn("always()", job("prepare-release"))
        # No installer or signing stage may run independently of the version
        # decision, whose prerequisite must have succeeded.
        for name in ("stage-native", "stage-windows"):
            scoped = job(name)
            self.assertIn("needs: prepare-release", scoped)
            self.assertIn("needs.prepare-release.outputs.stage == 'true'", scoped)
            self.assertNotIn("always()", scoped.split("    steps:", 1)[0])

    def test_mac_download_is_notarized_and_assessed_before_packaging_either_alias(self):
        stage = Path(".github/workflows/release.yml").read_text()
        ordered = ['xcrun notarytool submit "$dmg"', "jq -e '.status == \"Accepted\"'",
                   'xcrun stapler staple "$dmg"', 'xcrun stapler validate "$dmg"',
                   'spctl --assess --type open --context context:primary-signature',
                   'name: Prepare binaries for site packaging', 'name: Preserve native Tauri download names',
                   'name: Encrypt candidate for QA']
        positions = [stage.index(item) for item in ordered]
        self.assertEqual(positions, sorted(positions))
        self.assertIn("APPLE_PASSWORD: ${{ secrets.APPLE_PASSWORD }}", stage)
        self.assertIn('macos-installer-notarization.json', stage)

    def test_signed_source_lineage_requires_exact_unsigned_reference(self):
        root = self.root / "unsigned"
        root.mkdir()
        for name in control.INSTALLERS:
            (root/name).write_bytes(name.encode())
        args = (root, "10", "1", self.source)
        original = control.metadata("windows-unsigned", *args)
        self.assertEqual(original["product"], "app.user.wallet")
        self.assertEqual(original["feed"], control.FEED)
        with self.assertRaises(ValueError):
            control.metadata("windows-signed", *args)
        (root / control.INSTALLERS[0]).write_bytes(b"modified")
        self.assertNotEqual(original, control.metadata("windows-unsigned", *args))
        (root / "extra.exe").write_bytes(b"extra")
        with self.assertRaises(ValueError):
            control.metadata("windows-unsigned", *args)

    def test_archive_rejects_escape_and_duplicate_paths(self):
        for idx, names in enumerate([["../payload"], ["/file"], ["C:\\evil.exe"], ["sub/path/file"], ["file", "file"]]):
            zpath = self.root / f"bad{idx}.zip"
            with warnings.catch_warnings(), ZipFile(zpath, "w") as z:
                warnings.filterwarnings("ignore", message="Duplicate name")
                for name in names:
                    z.writestr(name, "payload")
            with self.subTest(names=names), self.assertRaises(ValueError):
                control.extract(zpath, self.root / f"result{idx}")

    def test_stable_release_floor_and_latest_are_source_specific(self):
        stable = dict(id=30, tag_name="v0.9.10", draft=False, prerelease=False)
        preview = dict(stable, id=31, tag_name="v1.0.0", prerelease=True)
        draft = dict(stable, id=32, tag_name="v2.1.0", draft=True)
        self.assertEqual(stable_version_floor([stable, preview, draft]), (0, 9, 10))
        self.assertTrue(latest_is_approved(stable, 30, "v0.9.10"))
        for candidate in (preview, draft, dict(stable, id=35), dict(stable, tag_name="v0.9.9")):
            self.assertFalse(latest_is_approved(candidate, 30, "v0.9.10"))
        for state in (True, False):
            with self.assertRaises(ValueError):
                require_stable_candidate(dict(stable, draft=state, prerelease=True), "v0.9.10")

    def test_existing_release_rejects_partial_public_or_changed_assets(self):
        inputs = {"one": "f"*64, "two": "e"*64}
        actual = [dict(name="one", digest="sha256:" + inputs["one"], state="uploaded")]
        self.assertEqual(validate_assets(actual, inputs, False), {"one"})
        for bad in (actual, actual * 2, [{**actual[0], "digest":"sha256:" + "7"*64}], [{**actual[0], "name":"extra"}]):
            with self.assertRaises(ValueError):
                validate_assets(bad, inputs, True)
        actual.append(dict(name="two", digest="sha256:" + inputs["two"], state="uploaded"))
        self.assertEqual(validate_assets(actual, inputs, True), set(inputs))

    def test_encrypt_decrypt_and_verify_real_files(self):
        private = self.root / "test-key.txt"
        subprocess.run(["age-keygen", "-o", str(private)], check=True, capture_output=True)
        recipient = subprocess.check_output(["age-keygen", "-y", str(private)], text=True).strip()
        source = self.root / "source"
        source.mkdir()
        for name in control.INSTALLERS:
            (source / name).write_text("test " + name)
        archive = self.root / "candidate.age"
        with patch.dict(os.environ, dict(CANDIDATE_RECIPIENT=recipient, GITHUB_SHA=self.source,
                                         GITHUB_RUN_ID="10", GITHUB_RUN_ATTEMPT="1")):
            control.seal("windows-unsigned", source, archive, None)
        self.assertNotIn(b"user-wallet-windows-x64", archive.read_bytes())
        key = next(i for i in private.read_text().splitlines() if i.startswith("AGE-SECRET"))
        inner = self.root / "payload.zip"
        subprocess.run(["age", "-d", "-i", "-", "-o", str(inner), str(archive)], input=(key+"\n").encode(), check=True)
        dest = self.root / "decrypted"
        identity = control.extract(inner, dest)
        self.assertEqual(identity, control.metadata("windows-unsigned", dest, "10", "1", self.source))

    def test_release_manifest_preserves_all_targets_and_rejects_foreign_feed(self):
        frontend, output = self.root / "frontend", self.root / "result"
        (frontend / "updater").mkdir(parents=True)
        version = control.config()["version"]
        grouped = {
            "macos-arm64": {"darwin-aarch64": "user-wallet-updater-darwin-aarch64.tar.gz"},
            "macos-x64": {"darwin-x86_64": "user-wallet-updater-darwin-x86_64.tar.gz"},
            "linux-x86_64": {"linux-x86_64": "user-wallet-updater-linux-x86_64.AppImage"},
            "windows-x64": {"windows-x86_64": "user-wallet-updater-windows-x86_64.exe",
                "windows-x86_64-nsis": "user-wallet-updater-windows-x86_64.exe",
                "windows-x86_64-msi": "user-wallet-updater-windows-x86_64.msi"}}
        for suffix, entries in grouped.items():
            for name in set(entries.values()):
                (frontend / "updater" / name).write_text(name)
            (frontend / ("manifest-" + suffix + ".json")).write_text(json.dumps(dict(version=version,
                platforms={target: dict(url=name, signature="test") for target, name in entries.items()})))
        for name in ("user-wallet-linux-x86_64.AppImage", "user-wallet-linux-x86_64.AppImage.asc",
                     "user-wallet-macos-arm64.dmg", "user-wallet-macos-x64.dmg", *control.INSTALLERS, "SHA256SUMS.asc"):
            (frontend / name).write_text(name)
        linux = frontend / "user-wallet-linux-x86_64.AppImage"
        (frontend / "SHA256SUMS").write_text(control.sha256(linux) + "  " + linux.name + "\n")
        (frontend / "index.html").write_text('<a href="./user-wallet-windows-x64.exe">Windows</a>')
        command = ["node", "scripts/stage-github-download-release.mjs", "--frontend", str(frontend),
                   "--output-root", str(output), "--release-repo", control.REPO, "--release-tag", "v"+version,
                   "--asset-prefix", "user-wallet", "--custom-domain", "userwallet.getmetanet.com"]
        subprocess.run(command, check=True, capture_output=True)
        first = (output / "pages" / "manifest.json").read_bytes()
        self.assertEqual(first, (output / "release-assets" / "latest.json").read_bytes())
        self.assertEqual(first, (output / "pages" / "latest.json").read_bytes())
        self.assertEqual(len(json.loads(first)["platforms"]), 6)
        self.assertEqual(json.loads(first)["platforms"]["windows-x86_64-msi"]["url"],
                         f"https://github.com/{control.REPO}/releases/download/v{version}/user-wallet-updater-windows-x86_64.msi")
        command[-1] = "other.example"
        self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)

    def test_real_updater_signatures_and_same_format_feed(self):
        keys = self.root / "fixture.key"
        cli = str(Path("node_modules/.bin/tauri").resolve())
        subprocess.run([cli, "signer", "generate", "--ci", "-w", str(keys), "-p", "fixture"],
                       capture_output=True, check=True)
        inputs, output = self.root / "installers", self.root / "signed"
        inputs.mkdir()
        for name in control.INSTALLERS:
            file = inputs/name
            file.write_bytes(b"fixture:" + name.encode())
            subprocess.run([cli, "signer", "sign", "-f", str(keys), "-p", "fixture", str(file)],
                           capture_output=True, check=True)
        preserve("windows-signed", inputs, output)
        cfg = control.config()
        cfg["plugins"]["updater"]["pubkey"] = Path(str(keys) + ".pub").read_text().strip()
        config = self.root / "config.json"
        config.write_text(json.dumps(cfg))
        command = ["node", "scripts/verify-updater-artifacts.mjs", "--frontend", str(output), "--tauri-config", str(config)]
        subprocess.run(command, check=True, capture_output=True)
        manifest_file = output / "manifest-windows-x64.json"
        manifest = json.loads(manifest_file.read_text())
        entries = manifest["platforms"]
        self.assertEqual(entries["windows-x86_64-nsis"], entries["windows-x86_64"])
        self.assertTrue(entries["windows-x86_64-msi"]["url"].endswith(".msi"))
        entries["windows-x86_64-msi"] = entries["windows-x86_64-nsis"]
        manifest_file.write_text(json.dumps(manifest))
        self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
        preserve("windows-signed", inputs, output)
        (output/"updater"/"user-wallet-updater-windows-x86_64.exe").write_text("other wallet")
        self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)


if __name__ == "__main__":
    unittest.main()
