"""Offline release rehearsal. No git writes, GitHub calls, or native execution."""

from copy import deepcopy
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import package_all
import publish
import release
from package_all import encode, load, write_archive


def bundles(root, packages):
    for arch, machine in release.ARCHES.items():
        directory = root / arch
        directory.mkdir(exist_ok=True)
        catalog = []
        for key, package in packages.items():
            native = 'backend' in package['nexus']['entry']
            path = directory / release.filename(package, arch if native else None)
            files = [('package.json', encode(package))]
            if native:
                header = b'\x7fELF' + bytes(14) + machine.to_bytes(2, 'little')
                files.append(('native/backend.so', header))
            if 'frontend' in package['nexus']['entry']:
                files.append(('dist/browser/index.js', b'export function activate() {}'))
            dist = {'tarball': 'http://localhost/' + path.name, 'integrity': write_archive(path, files)}
            if native:
                dist['platform'] = release.platform(arch)
            catalog.append({'id': key, 'versions': [{'package': package, 'distributions': [dist]}]})
        (directory / 'catalog.json').write_bytes(encode(catalog))


class Release(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.ssh = release.PREFIX + 'ssh'
        self.theme = release.PREFIX + 'theme'
        self.credentials = release.PREFIX + 'credentials'
        self.history = load(release.ROOT / 'catalog.json')
        self.packages = release.plugins()
        # Rehearse a complete upgrade without touching the working tree.
        for package in self.packages.values():
            package['version'] = '1.2.3'
            for key in release.dependencies(package):
                package['nexus']['dependsOn'][key] = '~1.2.3'
        for item in self.history:
            item['versions'] = [r for r in item['versions'] if r['package']['version'] in ('0.0.1', '0.0.2')]

    def test_upgrade_preserves_published_history(self):
        previous = deepcopy(self.history)
        selected = release.plan(self.packages, self.history)
        self.assertEqual(len(selected), 10)
        for key, package in selected.items():
            for dep in release.dependencies(package):
                self.assertLess(list(selected).index(dep), list(selected).index(key))
        bundles(self.root, selected)
        releases = release.assemble(selected, self.root)
        result = release.merge(self.history, releases)
        self.assertEqual(self.history, previous)
        for entry in previous:
            self.assertEqual(release.index(result)[entry['id']][:-1], entry['versions'])
        self.assertEqual(release.plan(self.packages, result), {})
        self.assertEqual(release.merge(result, releases), result)
        native = release.index(result)[self.ssh][-1]['distributions']
        self.assertEqual([d['platform']['arch'] for d in native], ['amd64', 'arm64'])
        self.assertTrue(all(d['integrity'].startswith('sha256-') for d in native))
        self.assertTrue(native[1]['tarball'].endswith('/ssh/v1.2.3/ssh-1.2.3-linux-arm64.tgz'))
        theme, = release.index(result)[self.theme][-1]['distributions']
        self.assertNotIn('platform', theme)
        self.assertTrue(theme['tarball'].endswith('/theme/v1.2.3/theme-1.2.3.tgz'))
        releases[0]['distributions'][0]['integrity'] = 'different'
        with self.assertRaisesRegex(ValueError, 'cannot replace'):
            release.merge(result, releases)

    def test_one_plugin_and_dependency_availability(self):
        with self.assertRaisesRegex(ValueError, 'publish compatible'):
            release.plan(self.packages, self.history, 'credentials')
        selected = release.plan(self.packages, self.history, 'ssh', '1.2.3')
        self.assertEqual(list(selected), [self.ssh])
        bundles(self.root, selected)
        updated = release.merge(self.history, release.assemble(selected, self.root))
        self.assertEqual(list(release.plan(self.packages, updated, 'credentials')), [self.credentials])
        self.assertEqual(release.plan(self.packages, updated, 'ssh'), {})
        release.index(updated)[self.ssh][-1]['distributions'].pop()
        with self.assertRaisesRegex(ValueError, 'publish compatible'):
            release.plan(self.packages, updated, 'credentials')
        self.packages[self.ssh]['version'] = '0.0.3'
        # Older Node releases satisfy the number, but cannot provide the native ABI.
        for package in self.packages.values():
            if self.ssh in release.dependencies(package):
                package['nexus']['dependsOn'][self.ssh] = '~0.0.2'
        with self.assertRaisesRegex(ValueError, 'publish compatible'):
            release.plan(self.packages, self.history, 'credentials')

    def test_version_checks(self):
        for value in ['01.0.0', '1.0', '1.2.3-dev', '1.2.3+meta', '1.0.9007199254740992']:
            with self.assertRaises(ValueError):
                release.version(value)
        for name, expected in [('missing', ''), ('ssh', '1.2.4'), ('', '1.2.3')]:
            with self.assertRaises(ValueError):
                release.plan(self.packages, self.history, name, expected)
        self.packages[self.theme]['version'] = '0.0.1'
        with self.assertRaisesRegex(ValueError, 'bump version'):
            release.plan(self.packages, self.history, 'theme')
        self.packages[self.ssh]['nexus']['dependsOn'] = {self.credentials: '~1.2.3'}
        with self.assertRaisesRegex(ValueError, 'cycle'):
            release.order(self.packages)

    def test_cargo_and_sdk_versions(self):
        directory = self.root / 'plugins' / 'ssh'
        directory.mkdir(parents=True)
        (directory / 'package.json').write_bytes(encode(self.packages[self.ssh]))
        (directory / 'Cargo.toml').write_text('[package]\nname="nexus-ssh"\nversion="1.2.3"')
        with patch.object(release, 'ROOT', self.root), patch.object(package_all, 'PLUGINS', directory.parent):
            for cargo_version in ('1.2.2', '1.2.3'):
                (directory / 'Cargo.lock').write_text(f'[[package]]\nname="nexus-ssh"\nversion="{cargo_version}"')
                if cargo_version == '1.2.2':
                    with self.assertRaisesRegex(ValueError, 'Cargo.lock'):
                        release.plugins()
                else:
                    self.assertEqual(release.plugins()[self.ssh], self.packages[self.ssh])
        (self.root / 'internal/version').mkdir(parents=True)
        (self.root / 'internal/version/version.go').write_text('const Host = "0.0.2"')
        (self.root / 'package.json').write_text('{"version":"0.0.2"}')
        self.packages[self.ssh]['peerDependencies']['nexus-terminal'] = '>=0.0.3'
        with self.assertRaisesRegex(ValueError, 'incompatible'):
            release.check_host(self.packages, self.root)

    def test_offline_preview_command(self):
        plugin = self.root / 'plugin'
        host = self.root / 'host'
        (host / 'internal/version').mkdir(parents=True)
        (host / 'internal/version/version.go').write_text('const Host = "1.2.3"')
        (host / 'package.json').write_text('{"version":"1.2.3"}')
        (plugin / 'scripts').mkdir(parents=True)
        for file in ('package_all.py', 'release.py'):
            shutil.copyfile(release.ROOT / 'scripts' / file, plugin / 'scripts' / file)
        for package in self.packages.values():
            name = package['name'].removeprefix(release.PREFIX)
            directory = plugin / 'plugins' / name
            directory.mkdir(parents=True)
            package['peerDependencies']['nexus-terminal'] = '>=1.2.3'
            (directory / 'package.json').write_bytes(encode(package))
            if 'frontend' in package['nexus']['entry']:
                (directory / 'src/browser').mkdir(parents=True)
                (directory / 'src/browser/index.ts').touch()
            if 'backend' in package['nexus']['entry']:
                crate = f'name="nexus-{name}"\nversion="1.2.3"'
                (directory / 'Cargo.toml').write_text('[package]\n' + crate)
                (directory / 'Cargo.lock').write_text('[[package]]\n' + crate)
        (plugin / 'catalog.json').write_bytes(encode(self.history))
        bundles(self.root, self.packages)
        output = subprocess.check_output([sys.executable, 'scripts/release.py', 'preview',
                                          '--artifacts', self.root], cwd=plugin)
        self.assertEqual(release.plan(self.packages, json.loads(output)), {})
        self.assertEqual(load(plugin / 'catalog.json'), self.history)

    def test_reject_bad_artifacts(self):
        selected = {self.ssh: self.packages[self.ssh]}
        for field in ['identity', 'architecture', 'integrity', 'missing', 'elf']:
            with self.subTest(field=field):
                bundles(self.root, selected)
                path = self.root / 'arm64/catalog.json'
                catalog = load(path)
                entry = catalog[0]['versions'][0]
                dist = entry['distributions'][0]
                if field == 'identity':
                    entry['package']['version'] = '1.2.4'
                elif field == 'architecture':
                    dist['platform']['arch'] = 'amd64'
                elif field == 'integrity':
                    dist['integrity'] = 'bad'
                elif field == 'missing':
                    entry['distributions'] = []
                else:
                    file = path.parent / release.filename(selected[self.ssh], 'arm64')
                    file.write_bytes((self.root / 'amd64' / release.filename(selected[self.ssh], 'amd64')).read_bytes())
                path.write_bytes(encode(catalog))
                with self.assertRaises(ValueError):
                    release.assemble(selected, self.root)

    def test_main_only(self):
        env = {'GITHUB_REF': 'refs/heads/main', 'GITHUB_REPOSITORY': release.REPOSITORY,
               'GITHUB_SHA': 'f' * 40, 'GITHUB_EVENT_NAME': 'push'}
        publish.verify_run(env)
        for field, value in [('GITHUB_REF', 'refs/heads/refactor/go-host'), ('GITHUB_REF', 'refs/tags/main'),
                             ('GITHUB_REPOSITORY', 'other/repo'), ('GITHUB_EVENT_NAME', 'pull_request'),
                             ('GITHUB_EVENT_NAME', 'workflow_dispatch')]:
            with self.assertRaises(ValueError):
                publish.verify_run({**env, field: value})
        publish.verify_run({**env, 'GITHUB_EVENT_NAME': 'workflow_dispatch', 'RELEASE_PLUGIN': 'ssh'})

    def test_publish_both_architectures_before_opening_draft(self):
        selected = {self.ssh: self.packages[self.ssh]}
        bundles(self.root, selected)
        item, = release.assemble(selected, self.root)
        assets = {}
        events = []

        def command(*args):
            if args[:3] == ('git', 'tag', '--list'):
                return ''
            self.assertEqual(args[:2], ('gh', 'release'))
            events.append(args[2])
            if args[2] == 'upload':
                path = Path(args[4])
                assets[path.name] = path.read_bytes()
            if args[2] == 'download':
                (Path(args[-1]) / args[5]).write_bytes(assets[args[5]])

        states = [None, {'isDraft': True, 'assets': []}, {'isDraft': False}]
        with patch.object(publish, 'run', command), patch.object(publish, 'api') as api, \
                patch.object(publish, 'release_info', side_effect=states):
            publish.publish_assets(item, self.root, 'source')
        api.assert_called_once_with('POST', 'refs', {'ref': 'refs/tags/ssh/v1.2.3', 'sha': 'source'})
        self.assertEqual(events, ['create', 'upload', 'download', 'upload', 'download', 'edit'])
        self.assertEqual(len(assets), 2)

    def test_retry_never_overwrites_published_bytes(self):
        selected = {self.theme: self.packages[self.theme]}
        bundles(self.root, selected)
        item, = release.assemble(selected, self.root)
        name = release.filename(selected[self.theme], None)
        existing = {'isDraft': False, 'assets': [{'name': name}]}

        def command(*args):
            if args[:3] == ('git', 'tag', '--list'):
                return args[3]
            if args[0] == 'git':
                return 'source'
            self.assertEqual(args[:3], ('gh', 'release', 'download'))
            (Path(args[-1]) / name).write_bytes((self.root / 'amd64' / name).read_bytes())

        with patch.object(publish, 'run', command), patch.object(publish, 'release_info', return_value=existing):
            publish.publish_assets(item, self.root, 'source')
            item['distributions'][0]['integrity'] = 'different'
            with self.assertRaisesRegex(ValueError, 'differs from'):
                publish.publish_assets(item, self.root, 'source')
            existing['assets'] = []
            with self.assertRaisesRegex(ValueError, 'missing'):
                publish.publish_assets(item, self.root, 'source')

    def test_catalog_conflict_reloads_history(self):
        bundles(self.root, self.packages)
        releases = release.assemble(self.packages, self.root)
        concurrent = release.merge(self.history, releases[1:2])
        history = [('first', self.history), ('second', concurrent)]
        writes = []

        def api(method, path, body):
            if path == 'trees':
                writes.append(json.loads(body['tree'][0]['content']))
            if method == 'PATCH':
                self.assertFalse(body['force'])
                if len(writes) == 1:
                    raise subprocess.CalledProcessError(1, 'gh', stderr='HTTP 422')
            return {'sha': 'hash'}

        with patch.object(publish, 'run', return_value='tree'), patch.object(publish, 'api', api), \
                patch.object(publish, 'current_main', side_effect=history):
            publish.update_catalog('source', releases[:1])
        self.assertEqual(writes[-1], release.merge(concurrent, releases[:1]))


if __name__ == '__main__':
    unittest.main()
