"""Validate official plugin versions and assemble a read-only release preview."""

import argparse
import base64
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import tarfile
from urllib.parse import urlsplit

from package_all import FORBIDDEN_SUFFIXES, encode, required_files
from plugin_sources import PLUGINS, PREFIX, ROOT, compatible, dependencies, load, order, plugins, version

REPOSITORY = '0honus0/nexus-plugin'
CATALOGS = {'dev': 'catalog-dev.json', 'main': 'catalog.json'}
ARCHES = {'amd64': 62, 'arm64': 183}
BROWSER_EXPORTS = ('./browser', './browser/ui')


def check_host(packages, host, sdk=None):
    manifest = load(host / 'package.json')
    if manifest.get('name') != 'nexus-terminal':
        raise ValueError('Expected the nexus-terminal host package')
    # The legacy host can satisfy the version floor without providing the browser SDK.
    scripts = manifest.get('scripts')
    build = scripts.get('build:sdk') if isinstance(scripts, dict) else None
    if not isinstance(build, str) or not build.strip():
        raise ValueError('Host is missing the browser SDK build:sdk script; check the selected host ref')
    exports = manifest.get('exports')
    for name in BROWSER_EXPORTS:
        target = exports.get(name) if isinstance(exports, dict) else None
        if not isinstance(target, str) or not target.startswith('./') or not target[2:].strip():
            raise ValueError(f'Host is missing the browser SDK export {name}; check the selected host ref')
    for key in order(packages):
        peers = packages[key].get('peerDependencies')
        required = peers.get('nexus-terminal') if isinstance(peers, dict) else None
        if not required or not compatible(manifest['version'], required):
            raise ValueError(f"{key} is incompatible with host {manifest['version']}")
    if sdk is not None:
        check_sdk(sdk, manifest['version'])


def check_sdk(directory, expected):
    # Check the installed package the plugin compiler sees, including links.
    root = directory.resolve()
    delivered = load(root / 'package.json')
    if delivered.get('name') != 'nexus-terminal' or delivered.get('version') != expected:
        raise ValueError(f'Expected the browser SDK for host {expected}')
    exports = delivered.get('exports')
    for name in BROWSER_EXPORTS:
        entry = exports.get(name) if isinstance(exports, dict) else None
        for kind in ('types', 'import'):
            target = entry.get(kind) if isinstance(entry, dict) else None
            if isinstance(target, str) and target.startswith('./'):
                file = (root / target).resolve()
                if file.is_relative_to(root) and file.is_file() and file.stat().st_size:
                    continue
            raise ValueError(f'Missing or invalid browser SDK {name} {kind}')


def platform(arch):
    return {'os': 'linux', 'arch': arch, 'libc': 'glibc', 'abi': '1'}


def available(release, required):
    package = release['package']
    entries = package['nexus']['entry']
    targets = [dist.get('platform') for dist in release['distributions']]
    if not compatible(package['version'], required):
        return False
    if 'backend' not in entries:
        return bool(entries.get('frontend')) and targets == [None]
    return entries['backend'] == 'native/backend.so' and len(targets) == len(ARCHES) and all(
        targets.count(platform(arch)) == 1 for arch in ARCHES
    )


def index(catalog):
    result = {}
    for item in catalog:
        key = item['id']
        versions = item['versions']
        if (key in result or any(r['package']['name'] != key for r in versions)
                or len({r['package']['version'] for r in versions}) != len(versions)):
            raise ValueError(f'Inconsistent catalog history for {key}')
        result[key] = versions
    return result


def plan(packages, catalog, plugin='', expected=''):
    if plugin and PREFIX + plugin not in packages:
        raise ValueError(f'Unknown plugin: {plugin}')
    if expected and (not plugin or packages[PREFIX + plugin]['version'] != expected):
        raise ValueError('Select a plugin and its exact current version')
    history = index(catalog)
    selected = {}
    for key in order(packages):
        if plugin and key != PREFIX + plugin:
            continue
        package = packages[key]
        current = version(package['version'])
        previous = history.get(key, [])
        if previous:
            latest = max(previous, key=lambda r: version(r['package']['version']))
            if latest['package'] == package and available(latest, package['version']):
                continue
            if version(latest['package']['version']) >= current:
                raise ValueError(f'{key}: bump version above {latest["package"]["version"]}, published versions are immutable')
        for dep, required in dependencies(package).items():
            if dep not in selected and not any(available(r, required) for r in history.get(dep, [])):
                raise ValueError(f'{key}: publish compatible {dep} {required} first')
        selected[key] = package
    return selected


def tag(package, branch='main'):
    return package['name'].removeprefix(PREFIX) + '/v' + package['version'] + ('-dev' if branch == 'dev' else '')


def filename(package, arch):
    suffix = '-linux-' + arch if arch else ''
    return tag(package).replace('/v', '-') + suffix + '.tgz'


def validate_archive(path, package, arch):
    if path.stat().st_size > 32 << 20:
        raise ValueError(f'{path}: download exceeds 32 MiB')
    with tarfile.open(path, 'r:gz') as tar:
        members = {item.name: item for item in tar}
        if len(members) != len(tar.getmembers()) or len(members) > 4096 or tar.offset > 128 << 20:
            raise ValueError(f'{path}: duplicate members or unpacked size limit exceeded')
        entries = package['nexus']['entry']
        if bool(arch) != ('backend' in entries):
            raise ValueError(f'{path}: platform does not match entrypoints')
        for name, item in members.items():
            asset = Path(name)
            if not item.isfile() or item.mtime != 0 or '..' in asset.parts or asset.as_posix() != name:
                raise ValueError(f'{path}: invalid archive member {name}')
            if name in {'package/package.json', 'package/NOTICE'}:
                continue
            if arch and name == 'package/native/backend.so':
                continue
            if ('frontend' not in entries or not name.startswith('package/dist/browser/')
                    or asset.suffix in FORBIDDEN_SUFFIXES):
                raise ValueError(f'{path}: unexpected archive member {name}')
        source = PLUGINS / package['name'].removeprefix(PREFIX)
        for entry in required_files(source, package) | {'package.json'}:
            member = members.get('package/' + entry)
            if not member or not member.size:
                raise ValueError(f'{path}: missing or empty {entry}')
        if json.load(tar.extractfile('package/package.json')) != package:
            raise ValueError(f'{path}: inconsistent package contents')
        if arch:
            header = tar.extractfile('package/native/backend.so').read(20)
            if header[:4] != b'\x7fELF' or int.from_bytes(header[18:20], 'little') != ARCHES[arch]:
                raise ValueError(f'{path}: expected a Linux {arch} backend')
    return 'sha256-' + base64.b64encode(hashlib.sha256(path.read_bytes()).digest()).decode()


def validate_distribution(directory, package, release, arch):
    key = package['name']
    dist, = release['distributions']
    file = filename(package, arch)
    if release['package'] != package or Path(urlsplit(dist['tarball']).path).name != file:
        raise ValueError(f'{key}: inconsistent {directory.name} catalog entry')
    if arch is None:
        if 'platform' in dist:
            raise ValueError(f'{key}: browser-only package has a platform')
    elif arch not in ARCHES or dist.get('platform') != platform(arch):
        raise ValueError(f'{key}: unexpected native platform for {arch}')
    integrity = validate_archive(directory / file, package, arch)
    if dist['integrity'] != integrity:
        raise ValueError(f'{key}: unexpected {directory.name} checksum')
    return integrity


def assemble(selected, artifacts, branch='main'):
    # Browser-only plugins are delivered once, from the tested amd64 bundle.
    sources = {arch: index(load(artifacts / arch / 'catalog.json')) for arch in ARCHES}
    releases = []
    for key, package in selected.items():
        distributions = []
        native = 'backend' in package['nexus']['entry']
        for arch, source in sources.items():
            release, = source[key]
            target = arch if native else None
            integrity = validate_distribution(artifacts / arch, package, release, target)
            if native or arch == 'amd64':
                file = filename(package, target)
                url = f'https://github.com/{REPOSITORY}/releases/download/{tag(package, branch)}/{file}'
                entry = {'tarball': url, 'integrity': integrity}
                if native:
                    entry['platform'] = platform(arch)
                distributions.append(entry)
        releases.append({'package': package, 'distributions': distributions})
    return releases


def merge(catalog, releases):
    result = deepcopy(catalog)
    history = index(result)
    for release in releases:
        package = release['package']
        key = package['name']
        if key not in history:
            history[key] = []
            result.append({'id': key, 'versions': history[key]})
        if release in history[key]:
            continue
        if any(version(r['package']['version']) >= version(package['version']) for r in history[key]):
            raise ValueError(f'{tag(package)}: cannot replace or downgrade a published version')
        history[key].append(deepcopy(release))
    if len(encode(result)) > 8 << 20:
        raise ValueError('Catalog exceeds the Go host limit of 8 MiB')
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['check', 'plan', 'preview'])
    parser.add_argument('--branch', choices=CATALOGS, default='main')
    parser.add_argument('--plugin', default='')
    parser.add_argument('--version', default='')
    parser.add_argument('--artifacts', type=Path)
    parser.add_argument('--sdk', type=Path, help='Verify the installed browser SDK as well as the host manifest')
    args = parser.parse_args()
    packages = plugins()
    check_host(packages, ROOT.parent / 'host', args.sdk)
    history = load(ROOT / CATALOGS[args.branch])
    if args.command == 'check':
        plan(packages, history)
        print(f'Validated {len(packages)} plugin manifests')
    else:
        chosen = plan(packages, history, args.plugin, args.version)
        if args.command == 'preview':
            if not args.artifacts:
                parser.error('preview requires --artifacts')
            print(encode(merge(history, assemble(chosen, args.artifacts, args.branch))).decode(), end='')
        else:
            print(json.dumps([tag(pkg, args.branch) for pkg in chosen.values()]))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, tarfile.TarError) as error:
        raise SystemExit(str(error)) from error
