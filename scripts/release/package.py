"""Preserve Tauri's native asset names and produce platform-specific Windows updater entries."""
from datetime import datetime, timezone
import json
from pathlib import Path
import shutil
import sys

from candidate import INSTALLERS, config, require


def one(directory, pattern):
    found = list(directory.glob(pattern))
    require(len(found) == 1 and found[0].is_file() and not found[0].is_symlink(),
            f"Expected one {pattern} in {directory}")
    return found[0]


def copy(src, dest):
    require(src.is_file() and not src.is_symlink(), f"Missing {src.name}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(src, dest)


def preserve(role, bundle, out):
    version = config()["version"]
    original = out / "original"
    def native(src, name, signed=True):
        copy(src, original / name)
        if signed:
            copy(Path(str(src) + ".sig"), original / (name + ".sig"))
    if role == "windows-unsigned":
        copy(one(bundle / "nsis", "*.exe"), out / INSTALLERS[0])
        copy(one(bundle / "msi", "*.msi"), out / INSTALLERS[1])
    elif role.startswith("macos-"):
        arch = "aarch64" if role == "macos-arm64" else "x64"
        native(one(bundle / "dmg", "*.dmg"), f"Peacock.Wallet_{version}_{arch}.dmg", False)
        native(one(bundle / "macos", "*.app.tar.gz"), f"Peacock.Wallet_{arch}.app.tar.gz")
    elif role == "linux-x86_64":
        native(one(bundle / "appimage", "*.AppImage"), f"Peacock.Wallet_{version}_amd64.AppImage")
        native(one(bundle / "deb", "*.deb"), f"Peacock.Wallet_{version}_amd64.deb")
        native(one(bundle / "rpm", "*.rpm"), f"Peacock.Wallet-{version}-1.x86_64.rpm")
    else:
        require(role == "windows-signed", "Unknown candidate role")
        platforms = {}
        for name, original_name, targets in (
                (INSTALLERS[0], f"Peacock.Wallet_{version}_x64-setup.exe", ["windows-x86_64", "windows-x86_64-nsis"]),
                (INSTALLERS[1], f"Peacock.Wallet_{version}_x64_en-US.msi", ["windows-x86_64-msi"])):
            src = bundle / name
            native(src, original_name)
            copy(src, out / name)
            extension = src.suffix
            # Older clients use the generic NSIS target. Both NSIS targets reference identical bytes.
            updater = "user-wallet-updater-windows-x86_64" + extension
            copy(src, out / "updater" / updater)
            signature = Path(str(src) + ".sig").read_text().strip()
            for target in targets:
                platforms[target] = dict(url=updater, signature=signature)
        (out / "manifest-windows-x64.json").write_text(json.dumps(dict(version=version,
            pub_date=datetime.now(timezone.utc).isoformat(), platforms=platforms), indent=2) + "\n")


if __name__ == "__main__":
    preserve(sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3]))
