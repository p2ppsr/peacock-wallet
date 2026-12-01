"""Check the previous release and the candidate with a public-only GPG keyring."""
import hashlib
import os
import re
from pathlib import Path
import subprocess
import sys
import tempfile
from urllib.request import urlopen

PRIMARY = "8519F11AAC61B8D087A6136D6C7C359299833474"
SIGNER = "A18ADE34735D52FEDE59F82765CF4B61CA549C51"
NAME = "user-wallet-linux-x86_64.AppImage"
PREVIOUS = {
    "SHA256SUMS": (100, "7a954583b93426148a4af3c7ee0291c32be8a1165d31ae75088b9e4c6eca4e06"),
    "SHA256SUMS.asc": (833, "3b2697e91d8cc4538e22203910b33b1988fbe4a03e6b3c3b8deb2afe31242ac7"),
}


def gpg(home, *args, data=None):
    return subprocess.run(
        ["gpg", "--no-options", "--batch", "--no-tty", "--homedir", str(home), *args],
        input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True,
        env={"HOME": str(home), "PATH": "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin"},
        timeout=75,
    ).stdout


def verified_signer(status):
    valid = [line.split() for line in status.decode("ascii").splitlines()
             if line.startswith("[GNUPG:] VALIDSIG ")]
    if len(valid) != 1 or len(valid[0]) != 12 or valid[0][2] != SIGNER or valid[0][-1] != PRIMARY:
        raise ValueError("Unexpected signing key")


def verify(home, payload):
    sig = Path(str(payload) + ".asc")
    verified_signer(gpg(home, "--status-fd", "1", "--verify", str(sig), str(payload)))


def check_previous(directory):
    for name, (size, digest) in PREVIOUS.items():
        url = "https://github.com/p2ppsr/peacock-wallet/releases/download/v0.9.9/" + name
        with urlopen(url, timeout=20) as response:
            data = response.read(size + 1)
        if len(data) != size or hashlib.sha256(data).hexdigest() != digest:
            raise ValueError("Prior published release evidence changed")
        (directory / name).write_bytes(data)


def verify_checksum(root):
    text = (root / "SHA256SUMS").read_text(encoding="ascii")
    match = re.fullmatch(r"([a-f0-9]{64}) [ *]" + re.escape(NAME) + r"\n?", text)
    if not match:
        raise ValueError("Unexpected checksum inventory")
    digest = hashlib.sha256()
    with (root / NAME).open("rb") as data:
        for chunk in iter(lambda: data.read(1024 * 1024), b""):
            digest.update(chunk)
    if digest.hexdigest() != match[1]:
        raise ValueError("AppImage checksum differs")


def export_public(root):
    credential = os.environ.pop("RELEASE_GPG_IDENTITY").encode()
    with tempfile.TemporaryDirectory(dir=root) as trusted:
        try:
            gpg(trusted, "--import", data=credential)
            del credential
            public = gpg(trusted, "--armor", "--export-options", "export-minimal", "--export", PRIMARY)
            if not public:
                raise ValueError("Missing expected issuer")
            with (root / "verification-cert.pgp").open("xb") as out:
                out.write(public)
        finally:
            subprocess.run(["gpgconf", "--homedir", trusted, "--kill", "gpg-agent"],
                           check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def verify_public_key(root, certificate, prior=False):
    if not certificate.startswith(b"-----BEGIN PGP PUBLIC KEY BLOCK-----") or len(certificate) > 32768:
        raise ValueError("Expected an armored public certificate")
    with tempfile.TemporaryDirectory(dir=root) as verifier:
        gpg(verifier, "--import", data=certificate)
        if gpg(verifier, "--with-colons", "--list-secret-keys"):
            raise ValueError("Expected a public-only verification keyring")
        keys = gpg(verifier, "--with-colons", "--list-keys")
        fingerprints = [line.split(b":")[9].decode() for line in keys.splitlines() if line.startswith(b"fpr:")]
        if not fingerprints or fingerprints[0] != PRIMARY or SIGNER not in fingerprints:
            raise ValueError("Unexpected release certificate")
        if prior:
            directory = Path(verifier)
            check_previous(directory)
            verify(verifier, directory / "SHA256SUMS")
        else:
            candidate = root / "candidate"
            verify(verifier, candidate / "SHA256SUMS")
            verify(verifier, candidate / NAME)
            verify_checksum(candidate)


if __name__ == "__main__":
    try:
        if os.getenv("GITHUB_ACTIONS") != "true" or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted":
            raise ValueError("Expected a disposable hosted runner")
        os.umask(0o077)
        root = Path(os.environ["RUNNER_TEMP"]) / "qa-native"
        if sys.argv[1:] == ["export-public"]:
            export_public(root)
        elif sys.argv[1:] == ["continuity"]:
            verify_public_key(root, (root / "verification-cert.pgp").read_bytes(), prior=True)
        elif sys.argv[1:] == ["verify"]:
            verify_public_key(root, os.environ.pop("LINUX_VERIFICATION_CERT").strip().encode())
        else:
            raise ValueError("Unknown command")
    except Exception:
        sys.exit("Linux publisher or released file verification failed.")
    print("Linux release verification step passed.")
