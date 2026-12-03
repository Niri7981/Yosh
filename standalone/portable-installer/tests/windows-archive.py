"""Verify that both Windows installation routes use the bootstrap bundled in the ZIP."""
import hashlib
import json
from pathlib import Path
import re
import unittest
import zipfile


ROOT = Path(__file__).resolve().parents[3]
OUT = ROOT / 'build.noindex/portable-installer'


class WindowsArchiveTest(unittest.TestCase):
    def test_both_install_paths_use_the_same_bootstrap(self):
        website = (OUT / 'win.ps1').read_text()
        url = re.search(r'\$source = "https://2049-web\.vercel\.app/downloads/([^"]+)"', website)
        self.assertIsNotNone(url)
        archive = OUT / url[1]
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        self.assertIn(f"$expectedHash = '{digest}'", website)
        self.assertEqual(archive.with_suffix('.zip.sha256').read_text().split(), [digest, archive.name])
        with zipfile.ZipFile(archive) as package:
            self.assertIsNone(package.testzip())
            common = 'install-windows.mjs'
            self.assertEqual(package.read(common), (ROOT / 'standalone/portable-installer' / common).read_bytes())
            self.assertIn(f"Join-Path $extract '{common}'", website)
            self.assertIn('& $node $installer $codexPathFile', website)
            self.assertIn(f'"%runtime%" "%~dp0{common}"', package.read('Install-Windows.cmd').decode('ascii'))
            for name in package.namelist():
                if name.startswith('package/'):
                    self.assertEqual(package.read(name), (OUT / name).read_bytes(), name)
            self.assertEqual(json.loads(package.read('package/package.json'))['version'],
                             json.loads((ROOT / 'standalone/portable-installer/package.json').read_bytes())['version'])


if __name__ == '__main__':
    unittest.main()
