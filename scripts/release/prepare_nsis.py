"""Prepare the exact Windows NSIS tools used by the locked Tauri CLI."""
from dataclasses import dataclass
from http.client import HTTPException
from io import BytesIO
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
import tempfile
import time
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
from zipfile import ZipFile


@dataclass(frozen=True)
class Asset:
    name: str
    size: int
    sha1: str
    sha256: str
    repo: str
    tag: str
    release_asset_id: int

    def urls(self):
        return (
            f"https://github.com/{self.repo}/releases/download/{self.tag}/{self.name}",
            f"https://api.github.com/repos/{self.repo}/releases/assets/{self.release_asset_id}",
        )


# SHA-1 comes from Tauri CLI 2.11.4's bundler. SHA-256 and sizes also match the official release.
NSIS = Asset("nsis-3.11.zip", 2361546, "ef7ff767e5cbd9edd22add3a32c9b8f4500bb10d",
             "c7d27f780ddb6cffb4730138cd1591e841f4b7edb155856901cdf5f214394fa1",
             "tauri-apps/binary-releases", "nsis-3.11", 317051073)
PLUGIN = Asset("nsis_tauri_utils.dll", 34304, "75197fee3c6a814fe035788d1c34ead39349b860",
               "5ba143b5db4a87d32d6e7802e033330aae56cbceabe0d1e3ba41948385ad4709",
               "tauri-apps/nsis-tauri-utils", "nsis_tauri_utils-v0.5.3", 345882097)


def verify(asset, data):
    if len(data) != asset.size:
        raise ValueError("unexpected byte count")
    if hashlib.sha256(data).hexdigest() != asset.sha256:
        raise ValueError("SHA-256 mismatch")
    if hashlib.sha1(data).hexdigest() != asset.sha1:
        raise ValueError("Tauri SHA-1 mismatch")


def download(url, size):
    req = Request(url, headers={"Accept": "application/octet-stream", "User-Agent": "Peacock-NSIS-QA"})
    with urlopen(req, timeout=45) as response:
        endpoint = urlsplit(response.url)
        if endpoint.scheme != "https" or endpoint.hostname not in {
            "github.com", "api.github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"
        }:
            raise ValueError("unexpected release asset host")
        if response.status != 200:
            raise ValueError("unexpected release asset status")
        return response.read(size + 1)


def verified_asset(asset, cache, fetch=download, pause=time.sleep):
    cache.mkdir(parents=True, exist_ok=True)
    target = cache / asset.name
    if target.is_file() and not target.is_symlink():
        try:
            with target.open("rb") as f:
                data = f.read(asset.size + 1)
            verify(asset, data)
            return data
        except (ValueError, OSError):
            print(f"Replacing invalid cached {asset.name}.")
    for round_number in range(2):
        for number, url in enumerate(asset.urls(), start=1):
            try:
                data = fetch(url, asset.size)
                verify(asset, data)
            except (OSError, ValueError, HTTPException) as error:
                print(f"{asset.name}: source {number}, attempt {round_number + 1} failed verification or transport "
                      f"({type(error).__name__}).")
                continue
            with tempfile.NamedTemporaryFile(dir=cache, delete=False) as temporary:
                temporary.write(data)
            Path(temporary.name).replace(target)
            return data
        if round_number == 0:
            pause(2)
    raise ValueError(f"Both official release paths failed to provide verified {asset.name} within the retry limit")


def stage_toolset(archive, plugin, tools_root):
    tools_root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=tools_root) as temp:
        scratch = Path(temp)
        staged = scratch / "NSIS"
        staged.mkdir()
        with ZipFile(BytesIO(archive)) as zipped:
            for entry in zipped.infolist():
                name = PurePosixPath(entry.filename)
                if (not name.parts or name.parts[0] != "nsis-3.11" or ".." in name.parts
                        or "\\" in entry.filename or ":" in entry.filename
                        or stat.S_IFMT(entry.external_attr >> 16) not in (0, stat.S_IFDIR, stat.S_IFREG)):
                    raise ValueError("Unexpected path or file type in verified NSIS distribution")
                destination = staged.joinpath(*name.parts[1:])
                if entry.is_dir():
                    destination.mkdir(parents=True, exist_ok=True)
                else:
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    with zipped.open(entry) as src, destination.open("xb") as dst:
                        shutil.copyfileobj(src, dst)
        if not (staged / "Bin" / "makensis.exe").is_file() or not (staged / "makensis.exe").is_file():
            raise ValueError("NSIS compiler missing from verified distribution")
        plugin_path = staged / "Plugins/x86-unicode/additional/nsis_tauri_utils.dll"
        plugin_path.parent.mkdir(parents=True, exist_ok=True)
        plugin_path.write_bytes(plugin)
        dest, previous = tools_root / "NSIS", scratch / "previous"
        if dest.is_symlink() or (dest.exists() and not dest.is_dir()):
            raise ValueError("Unexpected existing NSIS tool directory")
        if dest.exists():
            dest.rename(previous)
        try:
            staged.rename(dest)
        except OSError:
            if previous.exists():
                previous.rename(dest)
            raise


def main():
    if os.name != "nt" or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted":
        raise ValueError("Use a disposable hosted Windows runner to populate Tauri's tool directory")
    installed = json.loads(Path("node_modules/@tauri-apps/cli/package.json").read_text(encoding="utf-8"))
    if installed["version"] != "2.11.4":
        raise ValueError("Review the official NSIS tool pins against the new Tauri CLI before building")
    cache = Path(os.environ["RUNNER_TEMP"]) / "peacock-nsis-downloads"
    archive = verified_asset(NSIS, cache)
    plugin = verified_asset(PLUGIN, cache)
    stage_toolset(archive, plugin, Path(os.environ["LOCALAPPDATA"]) / "tauri")
    print("Official NSIS 3.11 and Tauri utility 0.5.3 passed SHA-256 and the locked bundler SHA-1.")


if __name__ == "__main__":
    main()
