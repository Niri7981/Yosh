"""Exercise the packaged Finder launcher and CLI using a disposable macOS home."""

import argparse
import gzip
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path, help="Website installer ZIP and its adjacent .sha256")
    args = parser.parse_args()
    archive = args.archive.resolve()
    expected = f"{hashlib.sha256(archive.read_bytes()).hexdigest()}  {archive.name}\n"
    assert archive.with_suffix(".zip.sha256").read_text() == expected
    source = (ROOT / "scripts/install-yosh-macos-cli.sh").read_bytes()
    assert gzip.decompress((archive.parent / "mac.gz").read_bytes()) == source

    with tempfile.TemporaryDirectory(dir=ROOT / "build.noindex", prefix="mac-zip-") as temp:
        root = Path(temp)
        downloads = root / "Extracted download"
        home = root / "New Mac user"
        home.mkdir(mode=0o700)
        env = {"HOME": str(home), "SHELL": "/bin/zsh", "ZDOTDIR": str(home),
               "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "TMPDIR": temp}
        subprocess.run(["/usr/bin/ditto", "-x", "-k", archive, downloads], check=True, env=env)
        launcher, = downloads.glob("*/Install.command")
        assert os.access(launcher, os.X_OK)
        assert (launcher.parent / "resources/mac.sh").read_bytes() == source
        subprocess.run([launcher, "--install-only"], check=True, env=env, cwd=home)
        shutil.rmtree(downloads)
        actual = subprocess.check_output(["/bin/zsh", "-lic", "command -v yosh && yosh --version"],
                                         text=True, cwd=home, env=env).splitlines()
        assert actual == [str(home / ".local/bin/yosh"), "0.2.20"], actual
    print("PASS: extracted Install.command installed offline; fresh zsh reports 0.2.20 after download removal.")


if __name__ == "__main__":
    main()
