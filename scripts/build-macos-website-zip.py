"""Wrap the official Apple Silicon Yosh preview with its website CLI installer."""

import argparse
import gzip
import hashlib
from pathlib import Path
import stat
import tempfile
import zipfile


ROOT = Path(__file__).resolve().parents[1]
OUTPUT_NAME = "yosh-0.2.20-macos-installer.2.zip"
FOLDER = "Yosh-0.2.20"
RELEASE_NAME = "yosh-local-dev.zip"
# Published v0.2.20-preview/yosh-local-dev.zip.sha256.
RELEASE_DIGEST = "bb08a7150ff048435c62b08cae5c526a4d2f674a5dec9fe592b904a0f95e8f94"
LAUNCHER = b"""#!/bin/sh
set -eu
root="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)/resources"
exec /bin/sh "$root/mac.sh" --archive "$root/yosh-local-dev.zip" --sha256-file "$root/yosh-local-dev.zip.sha256" "$@"
"""


def member(bundle, name, data, mode):
    entry = zipfile.ZipInfo(f"{FOLDER}/{name}")
    entry.create_system = 3
    entry.external_attr = (stat.S_IFREG | mode) << 16
    bundle.writestr(entry, data)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("release_zip", type=Path, help="The official v0.2.20-preview ZIP")
    parser.add_argument("--output-dir", type=Path, default=ROOT / "build.noindex/portable-installer")
    args = parser.parse_args()
    release = args.release_zip.read_bytes()
    if hashlib.sha256(release).hexdigest() != RELEASE_DIGEST:
        parser.error("The input does not match the published v0.2.20-preview ZIP checksum.")

    args.output_dir.mkdir(parents=True, exist_ok=True)
    output = args.output_dir / OUTPUT_NAME
    installer = (ROOT / "scripts/install-yosh-macos-cli.sh").read_bytes()
    with tempfile.TemporaryDirectory(dir=args.output_dir) as temp:
        package = Path(temp) / OUTPUT_NAME
        with zipfile.ZipFile(package, "w") as bundle:
            member(bundle, "Install.command", LAUNCHER, 0o755)
            member(bundle, "resources/mac.sh", installer, 0o644)
            member(bundle, f"resources/{RELEASE_NAME}", release, 0o644)
            checksum = f"{RELEASE_DIGEST}  {RELEASE_NAME}\n".encode("ascii")
            member(bundle, f"resources/{RELEASE_NAME}.sha256", checksum, 0o644)
        digest = hashlib.sha256(package.read_bytes()).hexdigest()
        sidecar = package.with_suffix(".zip.sha256")
        sidecar.write_text(f"{digest}  {output.name}\n", encoding="ascii")
        compressed = Path(temp) / "mac.gz"
        with compressed.open("wb") as file, gzip.GzipFile(filename="", mode="wb", fileobj=file, mtime=0) as stream:
            stream.write(installer)
        package.replace(output)
        sidecar.replace(output.with_suffix(".zip.sha256"))
        compressed.replace(args.output_dir / compressed.name)
    print(f"{digest}  {output}")


if __name__ == "__main__":
    main()
