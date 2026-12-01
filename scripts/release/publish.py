"""Create or resume publication of one verified Peacock GitHub Release."""
import json
import os
from pathlib import Path
import subprocess
import sys
import time

from candidate import REPO, config, require, sha256


def gh(*args):
    return subprocess.check_output(["gh", *args], text=True)


def list_releases():
    pages = json.loads(gh("api", "--paginate", "--slurp", f"repos/{REPO}/releases?per_page=100"))
    return [release for page in pages for release in page]


def validate_assets(actual, expected, complete):
    require(len(actual) == len({asset["name"] for asset in actual}), "Duplicate remote release assets")
    found = set()
    for asset in actual:
        name = asset["name"]
        require(name in expected and asset["state"] == "uploaded"
                and asset["digest"] == "sha256:" + expected[name], "Existing release asset differs: " + name)
        found.add(name)
    if complete:
        require(found == set(expected), "Remote release asset set is incomplete")
    return found


def stable_version_floor(releases):
    versions = []
    for release in releases:
        parts = release["tag_name"].removeprefix("v").split(".")
        if not release["draft"] and not release["prerelease"] and len(parts) == 3 and all(n.isdigit() for n in parts):
            versions.append(tuple(map(int, parts)))
    return max(versions, default=(0, 0, 0))


def require_stable_candidate(release, tag):
    require(release["tag_name"] == tag and not release["prerelease"],
            "Existing release is a preview or belongs to another version")


def latest_is_approved(latest, expected_id, tag):
    return (latest["id"] == expected_id and latest["tag_name"] == tag
            and not latest["prerelease"] and not latest["draft"])


def publish(root, commit):
    version = config()["version"]
    tag = "v" + version
    expected = {path.name: sha256(path) for path in root.iterdir()}
    require("latest.json" in expected and len(expected) >= 28, "Incomplete distribution")
    releases = list_releases()
    existing = next((r for r in releases if r["tag_name"] == tag), None)
    require(stable_version_floor(releases) <= tuple(map(int, version.split("."))),
            "Refusing to move the live feed backwards")
    if existing:
        require_stable_candidate(existing, tag)
    tagref = subprocess.run(["git", "rev-parse", "--verify", "-q", "refs/tags/" + tag + "^{commit}"],
                            capture_output=True, text=True)
    if tagref.returncode == 0:
        require(tagref.stdout.strip() == commit, "Release tag points to a different commit")
    if not existing:
        gh("release", "create", tag, "--repo", REPO, "--target", commit, "--draft", "--title", tag,
           "--notes", "Download the Peacock Wallet installer for your platform.")
        existing = next(r for r in list_releases() if r["tag_name"] == tag)
    require_stable_candidate(existing, tag)
    require(existing["target_commitish"] == commit or tagref.stdout.strip() == commit,
            "Existing release belongs to a different source")
    def assets():
        pages = json.loads(gh("api", "--paginate", "--slurp", f"repos/{REPO}/releases/{existing['id']}/assets?per_page=100"))
        return [a for page in pages for a in page]
    found = validate_assets(assets(), expected, not existing["draft"])
    for name in sorted(set(expected) - found):
        gh("release", "upload", tag, str(root / name), "--repo", REPO)
    validate_assets(assets(), expected, True)
    refreshed = json.loads(gh("api", f"repos/{REPO}/releases/{existing['id']}"))
    require_stable_candidate(refreshed, tag)
    if refreshed["draft"]:
        gh("release", "edit", tag, "--draft=false", "--latest", "--repo", REPO)
    release = json.loads(gh("api", f"repos/{REPO}/releases/tags/{tag}"))
    require(release["id"] == existing["id"] and not release["draft"], "Promoted release was not publicly readable")
    require_stable_candidate(release, tag)
    validate_assets(assets(), expected, True)
    for attempt in range(6):
        latest = json.loads(gh("api", f"repos/{REPO}/releases/latest"))
        if latest_is_approved(latest, release["id"], tag):
            break
        if attempt < 5:
            time.sleep(3)
    else:
        raise ValueError("GitHub latest does not resolve to the reviewed stable ID and tag; Pages has not been switched")
    ref = json.loads(gh("api", f"repos/{REPO}/commits/{tag}"))
    require(ref["sha"] == commit, "Promoted GitHub tag differs from the approved source")


if __name__ == "__main__":
    publish(Path(sys.argv[1]), os.environ["RELEASE_SOURCE"])
