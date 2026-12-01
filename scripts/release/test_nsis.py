from dataclasses import replace
import hashlib
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase, main
from unittest.mock import Mock
from zipfile import ZipFile

from prepare_nsis import Asset, stage_toolset, verified_asset, verify


def fixture(data, name="fixture.dll"):
    return Asset(name, len(data), hashlib.sha1(data).hexdigest(), hashlib.sha256(data).hexdigest(),
                 "tauri-apps/example", "fixture", 1)


def distribution(extra=None):
    payload = BytesIO()
    with ZipFile(payload, "w") as z:
        z.writestr("nsis-3.11/makensis.exe", b"compiler")
        z.writestr("nsis-3.11/Bin/makensis.exe", b"compiler")
        if extra:
            z.writestr(extra, b"unexpected")
    return payload.getvalue()


class PrefetchTests(TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.cache = self.root / "downloads"

    def test_size_and_both_independent_digests_are_required(self):
        data = b"verified"
        verify(fixture(data), data)
        for asset in (replace(fixture(data), size=1), replace(fixture(data), sha1="0"*40),
                      replace(fixture(data), sha256="0"*64)):
            with self.assertRaises(ValueError):
                verify(asset, data)

    def test_bad_primary_response_falls_back_and_then_reuses_only_verified_bytes(self):
        data = b"verified"
        asset = fixture(data)
        self.cache.mkdir()
        (self.cache / asset.name).write_bytes(b"corrupt cache")
        fetch = Mock(side_effect=[b"tampered", data])
        out = verified_asset(asset, self.cache, fetch, pause=lambda _: None)
        self.assertEqual(out, data)
        self.assertEqual((self.cache / asset.name).read_bytes(), data)
        self.assertEqual([call.args[0] for call in fetch.call_args_list], list(asset.urls()))
        fetch.reset_mock()
        self.assertEqual(verified_asset(asset, self.cache, fetch), out)
        fetch.assert_not_called()

    def test_timeout_or_wrong_digest_on_every_route_stops_before_install(self):
        asset = fixture(b"verified")
        fetch = Mock(side_effect=[TimeoutError(), b"tampered", b"tampered", TimeoutError()])
        pause = Mock()
        with self.assertRaisesRegex(ValueError, "retry limit"):
            verified_asset(asset, self.cache, fetch, pause)
        self.assertEqual(fetch.call_count, 4)
        pause.assert_called_once()
        self.assertFalse((self.cache / asset.name).exists())

    def test_replace_only_complete_toolset_and_preserve_prior_install_on_rejection(self):
        tools = self.root / "tools"
        stage_toolset(distribution(), b"plugin", tools)
        installed = tools / "NSIS/Plugins/x86-unicode/additional/nsis_tauri_utils.dll"
        self.assertEqual(installed.read_bytes(), b"plugin")
        self.assertTrue((tools / "NSIS/Bin/makensis.exe").is_file())
        for path in ("nsis-3.11/../outside.dll", "/elsewhere", "other/installer.exe", "nsis-3.11/dir\\file"):
            with self.assertRaises(ValueError):
                stage_toolset(distribution(path), b"plugin", tools)
            self.assertEqual(installed.read_bytes(), b"plugin")
        stage_toolset(distribution(), b"new plugin", tools)
        self.assertEqual(installed.read_bytes(), b"new plugin")


if __name__ == "__main__":
    main()
