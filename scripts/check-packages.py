"""Check an assembled local catalog without installing or running its plugins."""

import base64
import hashlib
import json
from pathlib import Path
import sys
import tarfile
import unittest
from urllib.parse import urlsplit


class LocalCatalog(unittest.TestCase):
    def test_production_packages(self):
        plugins = json.loads(catalog.read_text(encoding='utf-8'))
        names = {
            'ssh', 'remote-tools', 'credentials', 'connections', 'file-manager',
            'workspace', 'remote-desktop', 'oidc', 'passkey', 'theme',
        }
        ids = {'@nexus-terminal/' + name for name in names}
        self.assertCountEqual([plugin['id'] for plugin in plugins], ids)
        for plugin in plugins:
            with self.subTest(plugin=plugin['id']):
                name = plugin['id'].split('/')[-1]
                release, = plugin['versions']
                distribution, = release['distributions']
                package = release['package']
                self.assertEqual(package['name'], plugin['id'])
                source = Path(__file__).resolve().parents[1] / "plugins" / name / "package.json"
                self.assertEqual(package, json.loads(source.read_text(encoding="utf-8")))
                nexus = package['nexus']
                self.assertTrue(set(nexus.get('dependsOn', {})) <= ids)
                self.assertEqual(nexus.get('authMethods', False), name in {'oidc', 'passkey'})
                has_ui = name not in {'ssh', 'remote-tools'}
                has_backend = name != 'theme'
                self.assertEqual('frontend' in nexus['entry'], has_ui)
                self.assertEqual('backend' in nexus['entry'], has_backend)
                self.assertEqual('platform' in distribution, has_backend)
                if has_backend:
                    arch = distribution['platform']['arch']
                    self.assertIn(arch, {'amd64', 'arm64'})
                    self.assertEqual(distribution['platform'], {
                        'os': 'linux', 'arch': arch, 'libc': 'glibc', 'abi': '1',
                    })

                archive = catalog.parent / Path(urlsplit(distribution['tarball']).path).name
                digest = base64.b64encode(hashlib.sha256(archive.read_bytes()).digest()).decode()
                self.assertEqual(distribution['integrity'], 'sha256-' + digest)
                with tarfile.open(archive, mode='r:gz') as tar:
                    paths = tar.getnames()
                    self.assertEqual(len(paths), len(set(paths)), "duplicate archive entry")
                    self.assertEqual(paths.count('package/native/backend.so'), int(has_backend))
                    self.assertEqual(json.load(tar.extractfile('package/package.json')), package)
                    for item in tar:
                        self.assertTrue(item.isfile())
                        self.assertEqual(item.mtime, 0)
                        self.assertNotIn('..', Path(item.name).parts)
                        if item.name in {'package/package.json', 'package/NOTICE'}:
                            continue
                        if has_backend and item.name == 'package/native/backend.so':
                            continue
                        self.assertTrue(has_ui and item.name.startswith('package/dist/browser/'), item.name)
                        self.assertNotIn(Path(item.name).suffix, {'.node', '.so', '.ts', '.vue', '.map'})
                    if has_backend:
                        self.assertEqual(nexus['entry']['backend'], 'native/backend.so')
                        header = tar.extractfile('package/native/backend.so').read(20)
                        self.assertEqual(header[:4], b'\x7fELF')
                        self.assertEqual(int.from_bytes(header[18:20], 'little'), 62 if arch == 'amd64' else 183)
                    if has_ui:
                        self.assertEqual(nexus['entry']['frontend'], 'dist/browser/index.js')
                        for path in ['index.js', 'index.css', 'third-party-licenses.md']:
                            self.assertGreater(tar.getmember('package/dist/browser/' + path).size, 0)
                    if name == 'file-manager':
                        for path in ['pdf.wasm.worker.mjs', 'pdf-assets/pdf_viewer.css', 'pdf-assets/wasm/openjpeg.wasm']:
                            self.assertGreater(tar.getmember('package/dist/browser/' + path).size, 0)
                    if name == 'remote-desktop':
                        self.assertGreater(tar.getmember('package/dist/browser/ironrdp.wasm').size, 0)
                    if name in {'passkey', 'workspace'}:
                        self.assertGreater(tar.getmember('package/NOTICE').size, 0)


if __name__ == '__main__':
    if len(sys.argv) != 2:
        sys.exit('Usage: check-packages.py <path to catalog.json>')
    catalog = Path(sys.argv.pop())
    unittest.main()
