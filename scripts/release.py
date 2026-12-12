"""Validate official plugin versions and assemble a read-only release preview."""

import argparse
import base64
from copy import deepcopy
from graphlib import TopologicalSorter
import hashlib
import json
from pathlib import Path
import re
import tarfile
import tomllib
from urllib.parse import urlsplit

from package_all import ROOT, encode, load, manifest

REPOSITORY = '0honus0/nexus-plugin'
PREFIX = '@nexus-terminal/'
ARCHES = {'amd64': 62, 'arm64': 183}


def version(value):
    if not re.fullmatch(r'(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}', value):
        raise ValueError(f'Expected a stable MAJOR.MINOR.PATCH version, got {value}')
    parts = tuple(map(int, value.split('.')))
    if max(parts) >= 2**53:
        raise ValueError(f'Version exceeds browser integer range: {value}')
    return parts


def plugins():
    packages = {}
    for directory in sorted((ROOT / 'plugins').iterdir()):
        if not directory.is_dir():
            continue
        name = directory.name
        if not re.fullmatch(r'[a-z0-9][a-z0-9-]*', name):
            raise ValueError(f'Invalid plugin name: {name}')
        package = manifest(name)
        version(package['version'])
        if package.get('private') or package['type'] != 'module':
            raise ValueError(f'{name}: expected a public plugin module')
        if 'backend' in package['nexus']['entry']:
            crate = tomllib.loads((directory / 'Cargo.toml').read_text())['package']
            locked = tomllib.loads((directory / 'Cargo.lock').read_text())['package']
            if (crate['name'] != 'nexus-' + name or crate['version'] != package['version']
                    or not any(p['name'] == crate['name'] and p['version'] == crate['version'] for p in locked)):
                raise ValueError(f'{name}: package.json, Cargo.toml and Cargo.lock must agree')
        packages[package['name']] = package
    return packages


def compatible(actual, required):
    # Official manifests use a host floor and tilde ranges for plugin dependencies.
    if required.startswith('>='):
        return version(actual) >= version(required[2:])
    if required.startswith('~'):
        minimum = version(required[1:])
        return version(actual) >= minimum and version(actual)[:2] == minimum[:2]
    return version(actual) == version(required)


def dependencies(package):
    return package['nexus'].get('dependsOn', {})


def order(packages):
    graph = TopologicalSorter()
    for key, package in packages.items():
        for dep, required in dependencies(package).items():
            if dep not in packages or not compatible(packages[dep]['version'], required):
                raise ValueError(f'{key} requires {dep} {required}')
        graph.add(key, *dependencies(package))
    return list(graph.static_order())


def check_host(packages, host):
    sdk = load(host / 'package.json')['version']
    runtime = (host / 'internal/version/version.go').read_text()
    if not re.search(r'^const Host = "' + re.escape(sdk) + r'"$', runtime, re.M):
        raise ValueError('Host SDK and Go version differ')
    for key in order(packages):
        if not compatible(sdk, packages[key]['peerDependencies']['nexus-terminal']):
            raise ValueError(f'{key} is incompatible with host {sdk}')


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
    return entries['backend'] == 'native/backend.so' and all(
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


def tag(package):
    return package['name'].removeprefix(PREFIX) + '/v' + package['version']


def filename(package, arch):
    suffix = '-linux-' + arch if arch else ''
    return tag(package).replace('/v', '-') + suffix + '.tgz'


def validate_archive(path, package, arch):
    if path.stat().st_size > 32 << 20:
        raise ValueError(f'{path}: download exceeds 32 MiB')
    with tarfile.open(path, 'r:gz') as tar:
        names = tar.getnames()
        if (len(names) != len(set(names)) or any(not item.isfile() for item in tar)
                or json.load(tar.extractfile('package/package.json')) != package):
            raise ValueError(f'{path}: inconsistent package contents')
        for entry in package['nexus']['entry'].values():
            if tar.getmember('package/' + entry).size == 0:
                raise ValueError(f'{path}: empty entrypoint')
        if arch:
            header = tar.extractfile('package/native/backend.so').read(20)
            if header[:4] != b'\x7fELF' or int.from_bytes(header[18:20], 'little') != ARCHES[arch]:
                raise ValueError(f'{path}: expected a Linux {arch} backend')
        elif 'package/native/backend.so' in names:
            raise ValueError(f'{path}: unexpected native library')
    return 'sha256-' + base64.b64encode(hashlib.sha256(path.read_bytes()).digest()).decode()


def assemble(selected, artifacts):
    # The browser-only theme is delivered once, from the tested amd64 bundle.
    sources = {arch: index(load(artifacts / arch / 'catalog.json')) for arch in ARCHES}
    releases = []
    for key, package in selected.items():
        distributions = []
        native = 'backend' in package['nexus']['entry']
        for arch, source in sources.items():
            release, = source[key]
            dist, = release['distributions']
            target = arch if native else None
            file = filename(package, target)
            if (release['package'] != package or Path(urlsplit(dist['tarball']).path).name != file
                    or dist.get('platform') != (platform(arch) if native else None)):
                raise ValueError(f'{key}: inconsistent {arch} catalog entry')
            integrity = validate_archive(artifacts / arch / file, package, target)
            if dist['integrity'] != integrity:
                raise ValueError(f'{key}: unexpected {arch} checksum')
            if native or arch == 'amd64':
                url = f'https://github.com/{REPOSITORY}/releases/download/{tag(package)}/{file}'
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
    parser.add_argument('--plugin', default='')
    parser.add_argument('--version', default='')
    parser.add_argument('--artifacts', type=Path)
    args = parser.parse_args()
    packages = plugins()
    check_host(packages, ROOT.parent / 'host')
    history = load(ROOT / 'catalog.json')
    if args.command == 'check':
        index(history)
        print(f'Validated {len(packages)} plugin manifests')
    else:
        chosen = plan(packages, history, args.plugin, args.version)
        if args.command == 'preview':
            if not args.artifacts:
                parser.error('preview requires --artifacts')
            print(encode(merge(history, assemble(chosen, args.artifacts))).decode(), end='')
        else:
            print(json.dumps([tag(pkg) for pkg in chosen.values()]))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, tarfile.TarError) as error:
        raise SystemExit(str(error)) from error
