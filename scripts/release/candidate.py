"""Seal, retrieve and verify Peacock release candidates without rebuilding them."""
import argparse
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import subprocess
import tempfile
import zipfile

REPO = "p2ppsr/peacock-wallet"
PRODUCT = "app.user.wallet"
FEED = "https://userwallet.getmetanet.com/manifest.json"
STAGE = ".github/workflows/release.yml"
SIGN = ".github/workflows/sign-qualified-windows.yml"
PLATFORMS = ("macos-arm64", "macos-x64", "linux-x86_64")
INSTALLERS = ("user-wallet-windows-x64.exe", "user-wallet-windows-x64.msi")
METADATA = "candidate.json"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def sha256(file):
    h = hashlib.sha256()
    with file.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def config():
    data = json.loads(Path("src-tauri/tauri.conf.json").read_text())
    require(data["identifier"] == PRODUCT and data["productName"] == "Peacock Wallet", "Wrong product")
    require(data["plugins"]["updater"]["endpoints"] == [FEED], "Wrong updater feed")
    require(re.fullmatch(r"\d+\.\d+\.\d+", data["version"]), "Invalid release version")
    return data


def inventory(root):
    files = {}
    for entry in sorted(root.rglob("*")):
        require(not entry.is_symlink(), "Candidate contains a symbolic link")
        if entry.is_dir():
            continue
        name = entry.relative_to(root).as_posix()
        require(entry.is_file() and entry.stat().st_size > 0, "Empty or nonregular candidate member")
        require(re.fullmatch(r"(?:updater/|original/)?[A-Za-z0-9][A-Za-z0-9._-]*", name), "Invalid candidate filename")
        require(name != METADATA, "Unexpected candidate manifest")
        files[name] = sha256(entry)
    require(files, "Candidate is empty")
    return files


def metadata(role, root, run, attempt, commit, approved=None):
    require(re.fullmatch(r"[1-9]\d*", run) and re.fullmatch(r"[1-9]\d*", attempt), "Invalid run")
    require(re.fullmatch(r"[0-9a-f]{40}", commit), "Invalid source commit")
    files = inventory(root)
    if role == "windows-unsigned":
        require(set(files) == set(INSTALLERS), "Expected exactly two unsigned installers")
    if role == "windows-signed":
        require(isinstance(approved, dict) and set(approved) == {"run", "id", "digest"}
                and re.fullmatch(r"[1-9]\d*", approved["run"]) and re.fullmatch(r"[1-9]\d*", approved["id"])
                and re.fullmatch(r"[0-9a-f]{64}", approved["digest"]), "Missing reviewed unsigned artifact identity")
    else:
        require(approved is None, "Unexpected signed provenance")
    return dict(schema=1, repository=REPO, product=PRODUCT, feed=FEED, version=config()["version"],
                source=commit, run=run, attempt=attempt, role=role, files=files, unsignedArtifact=approved)


def seal(role, root, output, approved):
    identity = metadata(role, root, os.environ["GITHUB_RUN_ID"], os.environ["GITHUB_RUN_ATTEMPT"],
                        os.environ.get("RELEASE_SOURCE", os.environ["GITHUB_SHA"]), approved)
    recipient = os.environ["CANDIDATE_RECIPIENT"]
    require(re.fullmatch(r"age1[0-9a-z]{58}", recipient), "Set the QA age X25519 public recipient")
    with tempfile.TemporaryDirectory() as tmp:
        inner = Path(tmp) / "payload.zip"
        with zipfile.ZipFile(inner, "w", compression=zipfile.ZIP_STORED) as z:
            for name in identity["files"]:
                z.write(root / name, name)
            z.writestr(METADATA, json.dumps(identity))
        subprocess.run(["age", "-r", recipient, "-o", str(output), str(inner)], check=True)


def run_json(endpoint):
    return json.loads(subprocess.check_output(["gh", "api", "repos/" + REPO + endpoint]))


def source_for_stage(run_id):
    require(re.fullmatch(r"[1-9]\d*", run_id), "Invalid stage run ID")
    run = run_json("/actions/runs/" + run_id)
    require(run["repository"]["full_name"] == run["head_repository"]["full_name"] == REPO and
            run["path"] == STAGE and run["event"] in ("push", "workflow_dispatch")
            and str(run["id"]) == run_id and run["head_branch"] == "master" and run["status"] == "completed" and run["conclusion"] == "success",
            "Expected a successful Peacock candidate on master")
    source, authority = run["head_sha"], os.environ["GITHUB_SHA"]
    require(re.fullmatch(r"[0-9a-f]{40}", source) and re.fullmatch(r"[0-9a-f]{40}", authority), "Invalid commit")
    if source != authority:
        compare = run_json("/compare/" + source + "..." + authority)
        require(compare["merge_base_commit"]["sha"] == source, "Source is not part of this approved release branch")
    return source


def check_provenance(role, run, artifact, commit, wanted_run, wanted_id, wanted_digest):
    workflow = SIGN if role == "windows-signed" else STAGE
    require(run["repository"]["full_name"] == run["head_repository"]["full_name"] == REPO and
            run["path"] == workflow and run["status"] == "completed" and run["conclusion"] == "success"
            and run["head_branch"] == "master" and (workflow == SIGN or run["head_sha"] == commit) and
            run["event"] in (("workflow_dispatch",) if workflow == SIGN else ("push", "workflow_dispatch"))
            and str(run["id"]) == wanted_run, "Run is not a successful same-source Peacock candidate")
    link = artifact["workflow_run"]
    require(str(artifact["id"]) == wanted_id and artifact["name"] == "candidate-" + role
            and artifact["expired"] is False and artifact["digest"] == "sha256:" + wanted_digest
            and link["head_branch"] == "master" and link["head_sha"] == run["head_sha"] and link["id"] == run["id"]
            and link["repository_id"] == link["head_repository_id"] == run["repository"]["id"],
            "Artifact identity, digest or provenance differs from approval")


def check_producer(role, attempt, run, artifact):
    require(isinstance(attempt, str) and re.fullmatch(r"[1-9]\d*", attempt)
            and int(attempt) <= run["run_attempt"], "Invalid producing attempt")
    jobs = run_json(f"/actions/runs/{run['id']}/attempts/{attempt}/jobs?per_page=100")
    name = ("Sign " if role == "windows-signed" else "Stage ") + role
    producers = [j for j in jobs["jobs"] if j["name"] == name]
    require(jobs["total_count"] <= 100 and len(producers) == 1, "Missing or ambiguous artifact producer")
    job = producers[0]
    require(job["status"] == "completed" and job["conclusion"] == "success"
            and job["run_id"] == run["id"] and job["head_sha"] == run["head_sha"],
            "Artifact producer did not pass on the verified source")
    def instant(value):
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    require(instant(job["started_at"]) <= instant(artifact["created_at"]) <= instant(job["completed_at"]),
            "Artifact was not produced during the claimed successful job attempt")


def extract(inner, dest):
    dest.mkdir(parents=True, exist_ok=False)
    with zipfile.ZipFile(inner) as z:
        entries = z.infolist()
        require(len(entries) <= 60 and len(entries) == len({e.filename for e in entries}), "Invalid archive inventory")
        for e in entries:
            name = e.filename
            require(re.fullmatch(r"(?:updater/|original/)?[A-Za-z0-9][A-Za-z0-9._-]*", name)
                    and stat.S_IFMT(e.external_attr >> 16) in (0, stat.S_IFREG)
                    and 0 < e.file_size <= 2 * 1024**3, "Invalid candidate archive member")
            target = dest / name
            target.parent.mkdir(parents=True, exist_ok=True)
            with z.open(e) as src, target.open("xb") as out:
                shutil.copyfileobj(src, out)
    identity = json.loads((dest / METADATA).read_text())
    (dest / METADATA).unlink()
    return identity


def fetch(role, run_id, dest, approval, artifact_id=None, digest=None):
    require(re.fullmatch(r"[1-9]\d*", run_id), "Invalid workflow run ID")
    commit = os.environ.get("RELEASE_SOURCE", os.environ["GITHUB_SHA"])
    run = run_json("/actions/runs/" + run_id)
    if artifact_id is None:
        listed = run_json("/actions/runs/" + run_id + "/artifacts?per_page=100")["artifacts"]
        found = [a for a in listed if a["name"] == "candidate-" + role and not a["expired"]]
        require(len(found) == 1, "Expected a single same-run artifact")
        artifact_id = str(found[0]["id"])
        digest = found[0]["digest"].removeprefix("sha256:")
    require(re.fullmatch(r"[1-9]\d*", artifact_id) and re.fullmatch(r"[a-f0-9]{64}", digest or ""),
            "Invalid approved artifact ID or SHA-256")
    artifact = run_json("/actions/artifacts/" + artifact_id)
    check_provenance(role, run, artifact, commit, run_id, artifact_id, digest)
    with tempfile.TemporaryDirectory() as tmp:
        outer, encrypted, inner = (Path(tmp) / n for n in ("download.zip", "candidate.age", "payload.zip"))
        with outer.open("wb") as f:
            subprocess.run(["gh", "api", "repos/" + REPO + "/actions/artifacts/" + artifact_id + "/zip"], stdout=f, check=True)
        require(sha256(outer) == digest, "Downloaded bytes differ from the approved artifact")
        with zipfile.ZipFile(outer) as z:
            require(z.namelist() == ["candidate.age"], "Expected one encrypted candidate")
            with z.open("candidate.age") as src, encrypted.open("xb") as out:
                shutil.copyfileobj(src, out)
        identity_key = os.environ["CANDIDATE_IDENTITY"].strip()
        require(re.fullmatch(r"AGE-SECRET-KEY-1[A-Z0-9]{58}", identity_key), "Invalid QA recipient identity")
        subprocess.run(["age", "-d", "-i", "-", "-o", str(inner), str(encrypted)],
                       input=(identity_key + "\n").encode(), check=True)
        identity = extract(inner, dest)
    check_producer(role, identity["attempt"], run, artifact)
    require(identity == metadata(role, dest, run_id, identity["attempt"], commit, approval),
            "Candidate product, files, lineage, attempt or version differs from the verified run")


def check_already_signed(run_id, unsigned_id, reconciled=""):
    require(all(re.fullmatch(r"[1-9]\d*", i) for i in (run_id, unsigned_id)), "Invalid candidate reference")
    require(not reconciled or re.fullmatch(r"[1-9]\d*(?:,[1-9]\d*)*", reconciled),
            "Reconciliation must identify the prior signing run IDs")
    stage = run_json("/actions/runs/" + run_id)
    created = stage["created_at"][:10]
    require(re.fullmatch(r"\d{4}-\d{2}-\d{2}", created), "Invalid stage creation date")
    endpoint = f"repos/{REPO}/actions/workflows/sign-qualified-windows.yml/runs?event=workflow_dispatch&created=%3E%3D{created}&per_page=100"
    pages = json.loads(subprocess.check_output(["gh", "api", "--paginate", "--slurp", endpoint]))
    title = f"Sign Peacock unsigned artifact {unsigned_id} from stage {run_id}"
    uncertain = set()
    for run in (r for page in pages for r in page["workflow_runs"] if r["display_title"] == title):
        if str(run["id"]) == os.environ.get("GITHUB_RUN_ID") or run["status"] in ("queued", "pending", "waiting"):
            continue
        require(run["conclusion"] != "success", "Reuse the successful signing run for this artifact")
        require(run["status"] == "completed", "Another signing attempt is still active")
        for attempt in range(1, run["run_attempt"] + 1):
            jobs = run_json(f"/actions/runs/{run['id']}/attempts/{attempt}/jobs?per_page=100")["jobs"]
            for job in jobs:
                if any(step["name"] == "Authenticode sign approved MSI and NSIS"
                       and step["conclusion"] != "skipped" and step["started_at"] for step in job["steps"]):
                    uncertain.add(str(run["id"]))
    require(uncertain == (set(reconciled.split(",")) if reconciled else set()),
            "Reconcile prior provider attempts before dispatching again. Signing run IDs: " + ",".join(sorted(uncertain)))


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("command", choices=("seal", "fetch"))
    p.add_argument("role", choices=(*PLATFORMS, "windows-unsigned", "windows-signed"))
    p.add_argument("directory", type=Path)
    p.add_argument("--output", type=Path, default=Path("candidate.age"))
    p.add_argument("--run")
    p.add_argument("--id")
    p.add_argument("--digest")
    p.add_argument("--unsigned", nargs=3, metavar=("RUN", "ID", "DIGEST"))
    args = p.parse_args()
    approval = dict(zip(("run", "id", "digest"), args.unsigned)) if args.unsigned else None
    if args.command == "seal":
        seal(args.role, args.directory, args.output, approval)
    else:
        fetch(args.role, args.run, args.directory, approval, args.id, args.digest)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "source":
        print(source_for_stage(sys.argv[2]))
    elif len(sys.argv) in (4, 5) and sys.argv[1] == "check-unsigned":
        check_already_signed(*sys.argv[2:])
    else:
        main()
