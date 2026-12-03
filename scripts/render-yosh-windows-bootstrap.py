"""Emit the website bootstrap alongside its exact, already-built Windows ZIP."""
import argparse
import hashlib
import json
from pathlib import Path

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--output-dir', type=Path, default=root / 'build.noindex/portable-installer')
out = parser.parse_args().output_dir
version = json.loads((root / 'standalone/portable-installer/package.json').read_text())['version']
archive = out / f'yosh-{version}-windows-installer.3.zip'
with archive.open('rb') as release:
    sha = hashlib.sha256()
    for chunk in iter(lambda: release.read(1024 * 1024), b''):
        sha.update(chunk)
    digest = sha.hexdigest()
checksum = archive.with_suffix('.zip.sha256').read_text().split()
if checksum != [digest, archive.name]:
    raise ValueError('ZIP and companion checksum do not match')
template = (root / 'scripts/install-yosh-windows.ps1').read_text()
for key, value in [('__YOSH_WINDOWS_VERSION__', version), ('__YOSH_WINDOWS_SHA256__', digest), ('__YOSH_WINDOWS_ARCHIVE__', archive.name)]:
    if template.count(key) != 1:
        raise ValueError('Unexpected installer template')
    template = template.replace(key, value)
(output := out / 'win.ps1').write_bytes(template.encode('ascii'))
print(f'{output} -> {archive.name} ({digest})')
