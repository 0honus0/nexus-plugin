"""Offline release rehearsal. No git writes, GitHub calls, or native execution."""

from copy import deepcopy
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import ci_host
import package_all
import publish
import release
from package_all import encode, write_archive
from plugin_sources import PREFIX, ROOT, load, plugins


def host_manifest(version):
    return encode({
        'name': 'nexus-terminal', 'version': version,
        'scripts': {'build:sdk': 'node build.mjs'},
        'exports': {'./browser': './index.js', './browser/ui': './ui.js'},
    })


def write_plugin(root, package):
    name = package['name'].removeprefix(PREFIX)
    directory = root / 'plugins' / name
    directory.mkdir(parents=True, exist_ok=True)
    (directory / 'package.json').write_bytes(encode(package))
    if 'frontend' in package['nexus']['entry']:
        (directory / 'src/browser').mkdir(parents=True)
        (directory / 'src/browser/index.ts').touch()
    if 'backend' in package['nexus']['entry']:
        (directory / 'src/backend').mkdir(parents=True)
        (directory / 'src/backend/lib.rs').touch()
        crate = f'name="nexus-{name}"\nversion="{package["version"]}"'
        lib = '[lib]\npath="src/backend/lib.rs"\ncrate-type=["cdylib"]'
        (directory / 'Cargo.toml').write_text(f'[package]\n{crate}\n{lib}')
        (directory / 'Cargo.lock').write_text('[[package]]\n' + crate)
    return directory


def copy_scripts(root):
    scripts = root / 'scripts'
    scripts.mkdir(parents=True)
    for file in ('package_all.py', 'plugin_sources.py', 'release.py', 'check-packages.py'):
        shutil.copyfile(ROOT / 'scripts' / file, scripts / file)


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
                files.extend([
                    ('dist/browser/index.js', b'export function activate() {}'),
                    ('dist/browser/index.css', b'.app {}'),
                    ('dist/browser/third-party-licenses.md', b'licenses'),
                ])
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
        self.provider = PREFIX + 'fixture-provider'
        self.viewer = PREFIX + 'fixture-viewer'
        self.consumer = PREFIX + 'fixture-consumer'
        browser = {'frontend': 'dist/browser/index.js'}
        backend = {'backend': 'native/backend.so'}
        self.packages = {
            key: {
                'name': key, 'version': '1.2.3', 'type': 'module',
                'peerDependencies': {'nexus-terminal': '>=0.0.2'},
                'nexus': {'kind': 'extension', 'entry': entry},
            }
            for key, entry in [(self.provider, backend), (self.viewer, browser), (self.consumer, browser | backend)]
        }
        self.packages[self.consumer]['nexus']['dependsOn'] = {self.provider: '~1.2.3'}
        self.history = []
        for key, current in self.packages.items():
            old = deepcopy(current)
            old['version'] = '0.0.2'
            if 'backend' in old['nexus']['entry']:
                old['nexus']['entry']['backend'] = 'dist/node/index.js'
            self.history.append({'id': key, 'versions': [{'package': old, 'distributions': [{}]}]})

    def test_current_source_plan_includes_every_manifest_once(self):
        packages = plugins()
        expected = [load(file)['name'] for file in (ROOT / 'plugins').glob('*/package.json')]
        selected = release.plan(packages, [])
        self.assertCountEqual(selected, expected)
        published = set()
        for key, package in selected.items():
            self.assertTrue(set(release.dependencies(package)) <= published, key)
            published.add(key)

    def test_official_ranges_match_current_contract(self):
        packages = plugins()
        release.plan(packages, load(ROOT / 'catalog.json'))
        for key, package in packages.items():
            host = package['peerDependencies']['nexus-terminal']
            for previous in ('0.0.0', '1.1.0'):
                self.assertFalse(release.compatible(previous, host), key)
            optional = package['nexus'].get('optionalServices', {})
            for dependency, required in (release.dependencies(package) | optional).items():
                self.assertFalse(release.compatible('0.0.0', required), dependency)
                self.assertTrue(release.compatible(packages[dependency]['version'], required), dependency)

    def test_installed_sdk_matches_host_and_delivers_public_exports(self):
        (self.root / 'package.json').write_bytes(host_manifest('0.0.2'))
        sdk = self.root / 'sdk'
        sdk.mkdir()
        manifest = {'name': 'nexus-terminal', 'version': '0.0.2', 'exports': {}}
        for name in ('browser', 'browser/ui'):
            entry = {'types': './' + name + '.d.ts', 'import': './' + name + '.js'}
            manifest['exports']['./' + name] = entry
            for path in entry.values():
                (sdk / path).parent.mkdir(exist_ok=True)
                (sdk / path).write_text('export {};')

        def check():
            (sdk / 'package.json').write_bytes(encode(manifest))
            release.check_host(self.packages, self.root, sdk)

        check()
        manifest['version'] = '0.0.1'
        with self.assertRaisesRegex(ValueError, 'SDK'):
            check()
        manifest['version'] = '0.0.2'
        ui = manifest['exports']['./browser/ui']
        for target in ('./missing.d.ts', './../package.json', None):
            ui['types'] = target
            with self.assertRaisesRegex(ValueError, 'browser/ui types'):
                check()
        ui['types'] = './browser/ui.d.ts'
        (sdk / 'browser.js').write_text('')
        with self.assertRaisesRegex(ValueError, 'browser import'):
            check()

    def test_development_check_rejects_reusing_a_published_version(self):
        plugin = self.root / 'plugin'
        host = self.root / 'host'
        host.mkdir()
        (host / 'package.json').write_bytes(host_manifest('0.0.2'))
        copy_scripts(plugin)
        current = self.packages[self.provider]
        write_plugin(plugin, current)
        history = deepcopy(self.history)
        release.index(history)[self.provider][0]['package']['version'] = current['version']
        (plugin / 'catalog.json').write_bytes(encode(history))
        result = subprocess.run([sys.executable, 'scripts/release.py', 'check'],
                                cwd=plugin, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('published versions are immutable', result.stderr)

    def test_upgrade_preserves_published_history(self):
        previous = deepcopy(self.history)
        selected = release.plan(self.packages, self.history)
        self.assertEqual(selected, self.packages)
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
        native = release.index(result)[self.provider][-1]['distributions']
        self.assertEqual([d['platform']['arch'] for d in native], ['amd64', 'arm64'])
        self.assertTrue(all(d['integrity'].startswith('sha256-') for d in native))
        self.assertTrue(native[1]['tarball'].endswith('/fixture-provider/v1.2.3/fixture-provider-1.2.3-linux-arm64.tgz'))
        web, = release.index(result)[self.viewer][-1]['distributions']
        self.assertNotIn('platform', web)
        self.assertTrue(web['tarball'].endswith('/fixture-viewer/v1.2.3/fixture-viewer-1.2.3.tgz'))
        releases[0]['distributions'][0]['integrity'] = 'different'
        with self.assertRaisesRegex(ValueError, 'cannot replace'):
            release.merge(result, releases)

    def test_one_plugin_and_dependency_availability(self):
        with self.assertRaisesRegex(ValueError, 'publish compatible'):
            release.plan(self.packages, self.history, 'fixture-consumer')
        selected = release.plan(self.packages, self.history, 'fixture-provider', '1.2.3')
        self.assertEqual(list(selected), [self.provider])
        bundles(self.root, selected)
        updated = release.merge(self.history, release.assemble(selected, self.root))
        self.assertEqual(list(release.plan(self.packages, updated, 'fixture-consumer')), [self.consumer])
        self.assertEqual(release.plan(self.packages, updated, 'fixture-provider'), {})
        targets = release.index(updated)[self.provider][-1]['distributions']
        targets.append({'platform': {'os': 'windows'}})
        with self.assertRaisesRegex(ValueError, 'publish compatible'):
            release.plan(self.packages, updated, 'fixture-consumer')
        del targets[1:]
        with self.assertRaisesRegex(ValueError, 'publish compatible'):
            release.plan(self.packages, updated, 'fixture-consumer')
        self.packages[self.provider]['version'] = '0.0.3'
        # Older Node releases satisfy the number, but cannot provide the native ABI.
        for package in self.packages.values():
            if self.provider in release.dependencies(package):
                package['nexus']['dependsOn'][self.provider] = '~0.0.2'
        with self.assertRaisesRegex(ValueError, 'publish compatible'):
            release.plan(self.packages, self.history, 'fixture-consumer')

    def test_optional_services_are_not_release_prerequisites(self):
        viewer = self.packages[self.viewer]
        viewer['nexus']['optionalServices'] = {self.consumer: '~1.2.3'}
        self.packages[self.consumer]['nexus']['optionalServices'] = {self.viewer: '~1.2.3'}
        # Mutual optional services do not form a cycle in the dependency graph.
        self.assertCountEqual(release.plan(self.packages, []), self.packages)
        self.packages[self.consumer]['version'] = '2.0.0'
        selected = release.plan(self.packages, self.history, 'fixture-viewer')
        self.assertEqual(selected, {self.viewer: viewer})
        self.assertEqual(release.plan(selected, []), selected)
        bundles(self.root, selected)
        item, = release.assemble(selected, self.root)
        self.assertEqual(item['package'], viewer)
        # Stripping a declaration from the directory alone leaves a mismatched archive.
        altered = deepcopy(viewer)
        del altered['nexus']['optionalServices']
        archive = self.root / 'amd64' / release.filename(viewer, None)
        with self.assertRaisesRegex(ValueError, 'inconsistent package contents'):
            release.validate_archive(archive, altered, None)

    def test_optional_services_require_valid_browser_contracts(self):
        consumer = self.packages[self.consumer]
        directory = write_plugin(self.root, consumer)
        for invalid in (None, [], {self.consumer: '1.2.3'}, {self.provider: '1.2.3'}, {'bad': '1.2.3'},
                        {self.viewer + '/private': '1.2.3'}, {self.viewer: '~1.2'}, {self.viewer: False}):
            with self.subTest(optionalServices=invalid):
                consumer['nexus']['optionalServices'] = invalid
                (directory / 'package.json').write_bytes(encode(consumer))
                with self.assertRaises(ValueError):
                    plugins(directory.parent)
        consumer['nexus']['optionalServices'] = {self.viewer: '~1.2.3'}
        (directory / 'package.json').write_bytes(encode(consumer))
        self.assertEqual(plugins(directory.parent)[self.consumer], consumer)
        backend = self.packages[self.provider]
        backend['nexus']['optionalServices'] = {self.viewer: '~1.2.3'}
        write_plugin(self.root, backend)
        with self.assertRaisesRegex(ValueError, 'optionalServices'):
            plugins(directory.parent)
        del backend['nexus']['optionalServices']
        self.packages[self.viewer]['nexus']['optionalServices'] = {self.provider: '~1.2.3'}
        with self.assertRaisesRegex(ValueError, 'no browser entry'):
            release.order(self.packages)

    def test_version_checks(self):
        for value in ['01.0.0', '1.0', '1.2.3-dev', '1.2.3+meta', '1.0.9007199254740992']:
            with self.assertRaises(ValueError):
                release.version(value)
        for name, expected in [('missing', ''), ('fixture-provider', '1.2.4'), ('', '1.2.3')]:
            with self.assertRaises(ValueError):
                release.plan(self.packages, self.history, name, expected)
        self.packages[self.viewer]['version'] = '0.0.1'
        with self.assertRaisesRegex(ValueError, 'bump version'):
            release.plan(self.packages, self.history, 'fixture-viewer')
        self.packages[self.provider]['nexus']['dependsOn'] = {self.consumer: '~1.2.3'}
        with self.assertRaisesRegex(ValueError, 'cycle'):
            release.order(self.packages)

    def test_cargo_versions(self):
        directory = write_plugin(self.root, self.packages[self.provider])
        self.assertEqual(plugins(directory.parent)[self.provider], self.packages[self.provider])
        lock = directory / 'Cargo.lock'
        lock.write_text(lock.read_text().replace('1.2.3', '1.2.2'))
        with self.assertRaisesRegex(ValueError, 'Cargo.lock'):
            plugins(directory.parent)

    def test_host_version_without_sdk_contract_is_rejected(self):
        for scripts, exports in [
                ({}, {}),
                ({'build:sdk': ''}, {'./browser': './index.js', './browser/ui': './ui.js'}),
                ({'build:sdk': 'node build.mjs'}, {'./browser': './index.js'}),
                ({'build:sdk': 'node build.mjs'}, {'./browser': None, './browser/ui': './ui.js'}),
        ]:
            with self.subTest(scripts=scripts, exports=exports):
                (self.root / 'package.json').write_bytes(encode({
                    'name': 'nexus-terminal', 'version': '1.1.0', 'scripts': scripts, 'exports': exports,
                }))
                with self.assertRaisesRegex(ValueError, 'SDK'):
                    release.check_host(self.packages, self.root)

    def test_host_compatibility_uses_only_the_public_manifest(self):
        manifest = self.root / 'package.json'
        manifest.write_text('{"name":"unrelated","version":"0.0.2"}')
        with self.assertRaisesRegex(ValueError, 'nexus-terminal'):
            release.check_host(self.packages, self.root)
        manifest.write_bytes(host_manifest('0.0.2'))
        release.check_host(self.packages, self.root)
        self.packages[self.provider]['peerDependencies']['nexus-terminal'] = '>=0.0.3'
        with self.assertRaisesRegex(ValueError, 'incompatible'):
            release.check_host(self.packages, self.root)

    def test_offline_preview_command(self):
        plugin = self.root / 'plugin'
        host = self.root / 'host'
        host.mkdir()
        (host / 'package.json').write_bytes(host_manifest('1.2.3'))
        copy_scripts(plugin)
        for package in self.packages.values():
            write_plugin(plugin, package)
        (plugin / 'catalog.json').write_bytes(encode(self.history))
        bundles(self.root, self.packages)
        output = subprocess.check_output([sys.executable, 'scripts/release.py', 'preview',
                                          '--artifacts', self.root], cwd=plugin)
        self.assertEqual(release.plan(self.packages, json.loads(output)), {})
        self.assertEqual(load(plugin / 'catalog.json'), self.history)

    def test_local_catalog_follows_sources_not_published_history(self):
        copy_scripts(self.root)
        directory = self.root / 'plugins'
        command = [sys.executable, 'scripts/check-packages.py', 'amd64/catalog.json']
        write_plugin(self.root, self.packages[self.provider])
        for key in (self.viewer, self.consumer):
            with self.subTest(added=key):
                write_plugin(self.root, self.packages[key])
                sources = plugins(directory)
                bundles(self.root, sources)
                subprocess.check_output(command, cwd=self.root)
        removed = directory / self.viewer.removeprefix(PREFIX)
        shutil.rmtree(removed)
        (removed / 'dist/browser').mkdir(parents=True)
        stale = subprocess.run(command, cwd=self.root, capture_output=True, text=True)
        self.assertNotEqual(stale.returncode, 0)
        self.assertIn('unexpected', stale.stderr)
        sources = plugins(directory)
        bundles(self.root, sources)
        subprocess.check_output(command, cwd=self.root)
        merged = release.merge(self.history, release.assemble(sources, self.root))
        self.assertEqual(release.index(merged)[self.viewer], release.index(self.history)[self.viewer])
        write_plugin(self.root, self.packages[self.viewer])
        missing = subprocess.run(command, cwd=self.root, capture_output=True, text=True)
        self.assertNotEqual(missing.returncode, 0)
        self.assertIn(self.viewer, missing.stderr)

    def test_backend_selection_follows_transitive_manifest_dependencies(self):
        root = deepcopy(self.packages[self.consumer])
        root['name'] = PREFIX + 'fixture-root'
        root['nexus']['dependsOn'] = {self.consumer: '~1.2.3'}
        root['nexus']['optionalServices'] = {self.viewer: '~1.2.3'}
        self.packages[root['name']] = root
        selected = package_all.backend_packages(self.packages, ['fixture-root'], include_dependencies=True)
        self.assertEqual(set(selected), {root['name'], self.provider, self.consumer})
        self.assertTrue(all(set(p['nexus']['entry']) == {'backend'} for p in selected.values()))
        self.assertIn('frontend', root['nexus']['entry'])
        self.assertNotIn('optionalServices', selected[root['name']]['nexus'])
        self.assertIn('optionalServices', root['nexus'])
        explicit = package_all.backend_packages(self.packages, ['fixture-root'])
        self.assertEqual(set(explicit), {root['name']})
        with self.assertRaisesRegex(ValueError, 'missing native backend'):
            package_all.backend_packages(self.packages, ['fixture-viewer'])

    def test_native_packages_respect_login_entrypoints(self):
        nexus = self.packages[self.consumer]['nexus']
        nexus['login'] = dict(id='sample', start='begin', finish='end')
        with self.assertRaisesRegex(ValueError, 'login requires a full package'):
            package_all.backend_packages(self.packages, ['fixture-consumer'])
        del nexus['login']
        nexus['prelogin'] = True
        selected = package_all.backend_packages(self.packages, ['fixture-consumer'])
        self.assertNotIn('prelogin', selected[self.consumer]['nexus'])
        self.assertTrue(nexus['prelogin'])

    def test_native_packages_exclude_browser_only_dependencies(self):
        self.packages[self.consumer]['nexus']['dependsOn'][self.viewer] = '~1.2.3'
        for graph in (True, False):
            selected = package_all.backend_packages(self.packages, ['fixture-consumer'], include_dependencies=graph)
            self.assertNotIn(self.viewer, selected)
            self.assertEqual(selected[self.consumer]['nexus']['dependsOn'], {self.provider: '~1.2.3'})
            self.assertIn(self.viewer, self.packages[self.consumer]['nexus']['dependsOn'])

    def test_css_required_for_applications_and_opted_in_extensions(self):
        package = self.packages[self.viewer]
        directory = write_plugin(self.root, package)
        css = 'dist/browser/index.css'
        self.assertNotIn(css, package_all.required_files(directory, package))
        (directory / 'required-files.txt').write_text(css)
        self.assertIn(css, package_all.required_files(directory, package))
        (directory / 'required-files.txt').unlink()
        package['nexus']['kind'] = 'application'
        self.assertIn(css, package_all.required_files(directory, package))

    def test_browser_only_build_follows_sources_without_rust(self):
        copy_scripts(self.root)
        package = self.packages[self.viewer]
        package['nexus']['optionalServices'] = {self.consumer: '~1.2.3'}
        directory = write_plugin(self.root, package)
        browser = directory / 'dist/browser'
        browser.mkdir(parents=True)
        for name in ('index.js', 'index.css', 'third-party-licenses.md', 'worker.wasm'):
            (browser / name).write_bytes(b'fixture')
        (directory / 'required-files.txt').write_text('dist/browser/worker.wasm\nNOTICE\n')
        (directory / 'NOTICE').write_text('fixture')
        output = self.root / 'out'
        command = [sys.executable, 'scripts/package_all.py', 'https://example.test', output]
        subprocess.check_output(command, cwd=self.root, env={'PATH': ''})
        subprocess.check_output([sys.executable, 'scripts/check-packages.py', 'out/catalog.json'], cwd=self.root)
        (browser / 'worker.wasm').unlink()
        failed = subprocess.run(command, cwd=self.root, capture_output=True, text=True)
        self.assertNotEqual(failed.returncode, 0)
        self.assertIn('missing or empty dist/browser/worker.wasm', failed.stderr)

    def test_login_requires_valid_steps_and_both_sources(self):
        for key in self.packages:
            package = deepcopy(self.packages[key])
            directory = write_plugin(self.root, package)
            login = dict(id='sample', start='start', finish='complete')
            for value in (login, dict(login, redirect=False), dict(login, redirect='no'), True, dict(login, id='password'), dict(login, start='complete'), dict(login, finish='../x')):
                with self.subTest(plugin=key, value=value):
                    package['nexus']['login'] = value
                    (directory / 'package.json').write_bytes(encode(package))
                    if key == self.consumer and value in (login, dict(login, redirect=False)):
                        self.assertEqual(plugins(directory.parent)[key], package)
                    else:
                        with self.assertRaisesRegex(ValueError, 'login'):
                            plugins(directory.parent)
            (directory / 'package.json').write_bytes(encode(self.packages[key]))
        root = self.root / 'plugins'
        (root / 'fixture-consumer/src/browser/index.ts').unlink()
        with self.assertRaisesRegex(ValueError, 'entries'):
            plugins(root)

    def test_required_outputs_and_notice(self):
        package = self.packages[self.viewer]
        directory = write_plugin(self.root, package)
        bundles(self.root, {self.viewer: package})
        path = self.root / 'amd64' / release.filename(package, None)
        with patch.object(release, 'PLUGINS', directory.parent):
            for asset in ('NOTICE', 'dist/browser/worker.wasm'):
                (directory / 'required-files.txt').write_text(asset + '\n')
                with self.assertRaisesRegex(ValueError, 'missing or empty'):
                    release.validate_archive(path, package, None)
            (directory / 'required-files.txt').write_text('dist/browser/../../private.txt\n')
            with self.assertRaisesRegex(ValueError, 'invalid required file'):
                release.validate_archive(path, package, None)

    def test_reject_bad_artifacts(self):
        selected = {self.provider: self.packages[self.provider]}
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
                    file = path.parent / release.filename(selected[self.provider], 'arm64')
                    file.write_bytes((self.root / 'amd64' / release.filename(selected[self.provider], 'amd64')).read_bytes())
                path.write_bytes(encode(catalog))
                with self.assertRaises(ValueError):
                    release.assemble(selected, self.root)

    def test_only_manual_branch_releases(self):
        env = {'GITHUB_REF': 'refs/heads/main', 'GITHUB_REPOSITORY': release.REPOSITORY,
               'GITHUB_SHA': 'f' * 40, 'GITHUB_EVENT_NAME': 'workflow_dispatch'}
        self.assertEqual(publish.verify_run(env), 'main')
        self.assertEqual(publish.verify_run({**env, 'GITHUB_REF': 'refs/heads/dev'}), 'dev')
        for field, value in [('GITHUB_REF', 'refs/heads/refactor/go-host'), ('GITHUB_REF', 'refs/tags/main'),
                             ('GITHUB_REPOSITORY', 'other/repo'), ('GITHUB_EVENT_NAME', 'pull_request'),
                             ('GITHUB_EVENT_NAME', 'push')]:
            with self.assertRaises(ValueError):
                publish.verify_run({**env, field: value})
        publish.verify_run({**env, 'GITHUB_EVENT_NAME': 'workflow_dispatch', 'RELEASE_PLUGIN': 'fixture-provider'})

    def test_packaging_uses_only_the_supplied_libraries(self):
        package = self.packages[self.provider]
        selected = {self.provider: package}
        libraries = self.root / 'libraries'
        libraries.mkdir()
        output = self.root / 'output'
        stage = self.root / 'stage'
        stage.mkdir()
        with patch.object(package_all, 'plugins', return_value=selected), \
                patch.object(package_all, 'native_target', return_value=('target', 'amd64')), \
                patch.object(package_all, 'build', side_effect=AssertionError('unexpected rebuild')), \
                patch('builtins.print'):
            args = ('http://localhost', output, stage, None, None, libraries)
            with self.assertRaises(FileNotFoundError):
                package_all.main(*args)
            (libraries / 'fixture-provider.so').write_bytes(b'\x7fELF' + bytes(14) + b'\x3e\x00')
            package_all.main(*args)
        item, = load(output / 'catalog.json')
        release.validate_distribution(output, package, item['versions'][0], 'amd64')

    def test_host_selection_and_missing_digest(self):
        asset = {'name': 'nexus-terminal-0.1.1.tgz', 'digest': 'sha256:' + 'a' * 64}
        dev = {'draft': False, 'prerelease': True, 'tag_name': 'v0.1.1-dev.123', 'assets': [asset]}
        stable = dict(dev, prerelease=False, tag_name='v0.1.1')
        for branch, expected in [('dev', dev), ('main', stable)]:
            choice = ci_host.select([dict(expected, draft=True), stable, dev], branch, ['~0.1.0'])
            self.assertEqual(choice, (expected['tag_name'], asset['name'], 'a' * 64))
            self.assertEqual(ci_host.select([expected], branch, ['~0.2.0']), (branch, '', ''))
        asset['digest'] = None
        with self.assertRaises(ValueError):
            ci_host.select([dev], 'dev', ['~0.1.0'])

    def test_ci_checks_the_harness_and_peer_before_fanout(self):
        suite = self.root / 'backend/integration'
        suite.mkdir(parents=True)
        for missing in [suite / 'host_test.go', suite / 'testdata/ssh/server/main.go']:
            with self.assertRaisesRegex(ValueError, 'backend/integration'):
                ci_host.check_layout(self.root)
            missing.parent.mkdir(parents=True, exist_ok=True)
            missing.touch()
        ci_host.check_layout(self.root)

    def test_dev_ci_pins_the_current_host_source_unless_overridden(self):
        for event, override in [('push', ''), ('pull_request', ''), ('workflow_dispatch', ''),
                                ('workflow_dispatch', 'joint')]:
            output = self.root / 'ci-output'
            output.write_text('')
            env = {'BRANCH': 'dev', 'GITHUB_EVENT_NAME': event, 'HOST_REF': override, 'GITHUB_OUTPUT': str(output)}
            with patch.dict(os.environ, env), patch.object(ci_host.subprocess, 'check_output') as api:
                ci_host.main()
                api.assert_not_called()
            self.assertEqual(output.read_text(), f"ref={override or 'dev'}\nsdk=\ndigest=\n")

    def test_dev_release_is_isolated(self):
        selected = {self.provider: self.packages[self.provider]}
        bundles(self.root, selected)
        item, = release.assemble(selected, self.root, 'dev')
        for dist in item['distributions']:
            self.assertIn('/fixture-provider/v1.2.3-dev/', dist['tarball'])
        with patch.object(publish, 'current_catalog', return_value=('head', [])), \
                patch.object(publish, 'run', return_value='tree'), \
                patch.object(publish, 'api', return_value={'sha': 'abc'}) as api:
            publish.update_catalog('source', [item], 'dev')
        self.assertEqual(api.call_args_list[0].args[2]['tree'][0]['path'], 'catalog-dev.json')
        self.assertEqual(api.call_args.args[1], 'refs/heads/dev')

    def test_publish_both_architectures_before_opening_draft(self):
        selected = {self.provider: self.packages[self.provider]}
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
            publish.publish_assets(item, self.root, 'source', 'main')
        api.assert_called_once_with('POST', 'refs', {'ref': 'refs/tags/fixture-provider/v1.2.3', 'sha': 'source'})
        self.assertEqual(events, ['create', 'upload', 'download', 'upload', 'download', 'edit'])
        self.assertEqual(len(assets), 2)

    def test_retry_never_overwrites_published_bytes(self):
        selected = {self.viewer: self.packages[self.viewer]}
        bundles(self.root, selected)
        item, = release.assemble(selected, self.root)
        name = release.filename(selected[self.viewer], None)
        existing = {'isDraft': False, 'assets': [{'name': name}]}

        def command(*args):
            if args[:3] == ('git', 'tag', '--list'):
                return args[3]
            if args[0] == 'git':
                return 'source'
            self.assertEqual(args[:3], ('gh', 'release', 'download'))
            (Path(args[-1]) / name).write_bytes((self.root / 'amd64' / name).read_bytes())

        with patch.object(publish, 'run', command), patch.object(publish, 'release_info', return_value=existing):
            publish.publish_assets(item, self.root, 'source', 'main')
            item['distributions'][0]['integrity'] = 'different'
            with self.assertRaisesRegex(ValueError, 'differs from'):
                publish.publish_assets(item, self.root, 'source', 'main')
            existing['assets'] = []
            with self.assertRaisesRegex(ValueError, 'missing'):
                publish.publish_assets(item, self.root, 'source', 'main')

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
                patch.object(publish, 'current_catalog', side_effect=history):
            publish.update_catalog('source', releases[:1], 'main')
        self.assertEqual(writes[-1], release.merge(concurrent, releases[:1]))


if __name__ == '__main__':
    unittest.main()
