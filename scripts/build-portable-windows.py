"""Build a Windows acceptance ZIP for x64 and ARM64 from the portable npm package."""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import tarfile
import tempfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'build.noindex/portable-installer'
CACHE = ROOT / 'build.noindex/portable-download-cache'
NODE = '24.21.0'
# Official checksums for the release archives, https://nodejs.org/dist/v24.21.0/SHASUMS256.txt
ARCHIVES = {
    'x64': '158f7685b44de51f6c0df1d153526cbcd3e1bc739a8dfc607721cef75de9e541',
    'arm64': '8779b1bde1d39f8d420e3b57aa657b39891af434d3de44a919044cec06785921',
}


def archive(arch, checksum):
    CACHE.mkdir(parents=True, exist_ok=True)
    name = f'node-v{NODE}-win-{arch}.zip'
    path = CACHE / name
    if not path.exists():
        with tempfile.NamedTemporaryFile(dir=CACHE, delete=False) as dest:
            partial = Path(dest.name)
            try:
                url = f'https://nodejs.org/dist/v{NODE}/{name}'
                with urllib.request.urlopen(url, timeout=120) as response:
                    while chunk := response.read(1024 * 1024):
                        dest.write(chunk)
                dest.flush()
                if hashlib.sha256(partial.read_bytes()).hexdigest() != checksum:
                    raise ValueError(f'Unexpected digest for {name}')
                os.replace(partial, path)
            finally:
                partial.unlink(missing_ok=True)
    if hashlib.sha256(path.read_bytes()).hexdigest() != checksum:
        raise ValueError(f'Unexpected digest for {name}')
    return zipfile.ZipFile(path)


def runtime_files(released_tgz):
    if released_tgz is None:
        package = OUT / 'package'
        if not (package / 'package.json').is_file():
            raise ValueError('Run node scripts/build-portable-installer.mjs first')
        return {f'package/{file.relative_to(package).as_posix()}': file.read_bytes()
                for file in sorted(package.rglob('*')) if file.is_file()}

    # Revision 2 changed the Windows installer around the already distributed runtime.
    data = released_tgz.read_bytes()
    if hashlib.sha256(data).hexdigest() != '94aa9dd79369951f5df9e0f3b73e972a0fd10302c330bcf209dc1b22c235e5a1':
        raise ValueError('Expected the official Yosh portable.1 npm archive')
    with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as bundle:
        return {member.name: bundle.extractfile(member).read()
                for member in sorted(bundle.getmembers(), key=lambda entry: entry.name) if member.isfile()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--released-runtime-tgz', type=Path, help='Reproduce installer.2 with the published portable.1 runtime')
    parser.add_argument('--output-dir', type=Path, default=OUT)
    args = parser.parse_args()
    files = runtime_files(args.released_runtime_tgz)
    version = json.loads(files['package/package.json'])['version']
    args.output_dir.mkdir(parents=True, exist_ok=True)
    path = args.output_dir / f'yosh-{version}-windows-installer.2.zip'
    stage = path.with_suffix('.partial')
    def write(z, name, data):
        entry = zipfile.ZipInfo(name)
        entry.compress_type = zipfile.ZIP_DEFLATED
        z.writestr(entry, data)
    try:
        with zipfile.ZipFile(stage, 'w') as z:
            for name, data in files.items():
                write(z, name, data)
            for arch, sha in ARCHIVES.items():
                with archive(arch, sha) as upstream:
                    prefix = f'node-v{NODE}-win-{arch}/'
                    write(z, f'runtime/{arch}/node.exe', upstream.read(prefix + 'node.exe'))
                    if arch == 'x64':
                        write(z, 'runtime/LICENSE.txt', upstream.read(prefix + 'LICENSE'))
            write(z, 'install-windows.mjs', (ROOT / 'standalone/portable-installer/install-windows.mjs').read_bytes())
            command = (ROOT / 'standalone/portable-installer/Install-Windows.cmd').read_text()
            write(z, 'Install-Windows.cmd', command.replace('\n', '\r\n').encode('ascii'))
        digest = hashlib.sha256(stage.read_bytes()).hexdigest()
        stage.replace(path)
        path.with_suffix('.zip.sha256').write_text(f'{digest}  {path.name}\n')
        print(path, digest)
    finally:
        stage.unlink(missing_ok=True)


if __name__ == '__main__':
    main()
