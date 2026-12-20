"""Assemble production plugin distributions from freshly built artifacts."""

import argparse
import base64
from copy import deepcopy
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import tarfile
from urllib.parse import urlsplit

from plugin_sources import PLUGINS, PREFIX, ROOT, dependencies, order, plugins

FORBIDDEN_SUFFIXES = {'.map', '.ts', '.node', '.so', '.vue'}


def encode(data):
    return (json.dumps(data, ensure_ascii=False, indent=2) + '\n').encode()


def backend_packages(packages, names, include_dependencies=False):
    keys = {PREFIX + name for name in names}
    browser_only = {key for key, package in packages.items() if 'backend' not in package['nexus']['entry']}
    if include_dependencies:
        # Consumers appear before their providers in reverse topological order.
        for key in reversed(order(packages)):
            if key in keys:
                keys.update(dependencies(packages[key]).keys() - browser_only)
    selected = {}
    for key in sorted(keys):
        if key not in packages or 'backend' not in packages[key]['nexus']['entry']:
            raise ValueError(f'{key}: missing native backend')
        package = deepcopy(packages[key])
        if 'login' in package['nexus']:
            raise ValueError(f'{key}: login requires a full package with a frontend')
        package['nexus']['entry'].pop('frontend', None)
        package['nexus'].pop('prelogin', None)
        package['nexus'].pop('optionalServices', None)
        # Native-only test packages cannot consume browser services.
        for dep in dependencies(package).keys() & browser_only:
            del package['nexus']['dependsOn'][dep]
        if not dependencies(package):
            package['nexus'].pop('dependsOn', None)
        selected[key] = package
    return selected


def required_files(directory, package):
    """A plugin can require extra outputs. Declarations never select files for inclusion."""
    entries = package['nexus']['entry']
    required = set(entries.values())
    if 'frontend' in entries:
        required.add('dist/browser/third-party-licenses.md')
        if package['nexus']['kind'] == 'application':
            required.add('dist/browser/index.css')
    if (directory / 'NOTICE').is_file():
        required.add('NOTICE')
    spec = directory / 'required-files.txt'
    if spec.is_file():
        for line in spec.read_text(encoding='utf-8').splitlines():
            path = Path(line)
            if line == 'NOTICE':
                required.add(line)
            elif (not line.startswith('dist/browser/') or '..' in path.parts or path.as_posix() != line
                  or path.suffix in FORBIDDEN_SUFFIXES):
                raise ValueError(f'{spec}: invalid required file {line!r}')
            elif 'frontend' in entries:
                required.add(line)
    return required


def build(name, version, target):
    print(f'Building {name} (Rust)', flush=True)
    path = PLUGINS / name / 'Cargo.toml'
    args = ['--manifest-path', path, '--locked']
    meta = json.loads(subprocess.check_output(['cargo', 'metadata', *args, '--no-deps', '--format-version', '1']))
    package, = meta['packages']
    if package['name'] != 'nexus-' + name or package['version'] != version:
        raise ValueError(f'{name}: mismatched Cargo package')
    lib, = [item for item in package['targets'] if item['crate_types'] == ['cdylib']]
    subprocess.run(['cargo', 'build', *args, '--lib', '--release', '--target', target], check=True)
    return Path(meta['target_directory']) / target / 'release' / ('lib' + lib['name'] + '.so')


def files(name, package, library):
    yield 'package.json', encode(package)
    if library:
        yield 'native/backend.so', library.read_bytes()
    root = PLUGINS / name
    for entry in required_files(root, package) - {'native/backend.so'}:
        path = root / entry
        if not path.is_file() or path.stat().st_size == 0:
            raise ValueError(f'{name}: missing or empty {entry}')
    notice = root / 'NOTICE'
    if notice.is_file():
        yield 'NOTICE', notice.read_bytes()
    if 'frontend' in package['nexus']['entry']:
        directory = root / 'dist/browser'
        for asset in sorted(directory.rglob('*')):
            if asset.is_symlink() or asset.suffix in FORBIDDEN_SUFFIXES:
                raise ValueError(f'{name}: unexpected browser asset {asset.name}')
            if asset.is_file():
                yield 'dist/browser/' + asset.relative_to(directory).as_posix(), asset.read_bytes()


def write_archive(archive, entries):
    # A portable tar with stable ordering, no local path, uid, gid or build timestamps.
    with archive.open('wb') as output, gzip.GzipFile(filename='', fileobj=output, mode='wb', mtime=0) as stream:
        with tarfile.open(mode='w|', fileobj=stream, format=tarfile.USTAR_FORMAT) as tar:
            for count, (path, content) in enumerate(entries, start=1):
                item = tarfile.TarInfo('package/' + path)
                item.size = len(content)
                tar.addfile(item, io.BytesIO(content))
        if count > 4096 or stream.tell() > 128 << 20:
            raise ValueError(f'{archive.name}: exceeds unpacked size or file count limit')
    if archive.stat().st_size > 32 << 20:
        raise ValueError(f'{archive.name}: exceeds download limit')
    return 'sha256-' + base64.b64encode(hashlib.sha256(archive.read_bytes()).digest()).decode()


def native_target():
    info = subprocess.check_output(['rustc', '-vV'], text=True)
    target = next(line[6:] for line in info.splitlines() if line.startswith('host: '))
    arch = {'x86_64-unknown-linux-gnu': 'amd64', 'aarch64-unknown-linux-gnu': 'arm64'}.get(target)
    if not arch:
        raise ValueError(f'Unsupported native target: {target}')
    # A shared target directory lets independent crates reuse identical dependencies.
    os.environ.setdefault('CARGO_TARGET_DIR', str(ROOT / 'target'))
    return target, arch


def main(base, out, stage, backends, graph, libraries=None):
    url = urlsplit(base)
    if url.scheme not in {'http', 'https'} or not url.hostname or url.username is not None or url.query or url.fragment:
        raise ValueError('Invalid repository base URL')
    packages = plugins()
    if graph is not None:
        packages = backend_packages(packages, [graph], include_dependencies=True)
    elif backends is not None:
        packages = backend_packages(packages, backends)
    else:
        order(packages)
    if any('backend' in package['nexus']['entry'] for package in packages.values()):
        target, arch = native_target()
    catalog = []
    for key, package in packages.items():
        name = key.removeprefix(PREFIX)
        library = None
        if 'backend' in package['nexus']['entry']:
            library = libraries / (name + '.so') if libraries else build(name, package['version'], target)
        suffix = '-linux-' + arch if library else ''
        archive = stage / f"{name}-{package['version']}{suffix}.tgz"
        distribution = {
            'tarball': base.rstrip('/') + '/' + archive.name,
            'integrity': write_archive(archive, files(name, package, library)),
        }
        if library:
            distribution['platform'] = {'os': 'linux', 'arch': arch, 'libc': 'glibc', 'abi': '1'}
        catalog.append({'id': package['name'], 'versions': [{'package': package, 'distributions': [distribution]}]})

    out.mkdir(parents=True, exist_ok=True)
    for archive in sorted(stage.glob('*.tgz')):
        shutil.copyfile(archive, out / archive.name)
        print(out / archive.name)
    (out / 'catalog.json').write_bytes(encode(catalog))
    print(out / 'catalog.json')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('base')
    parser.add_argument('out', type=Path)
    parser.add_argument('--libraries', type=Path, help='Use prebuilt native libraries for the current platform')
    selection = parser.add_mutually_exclusive_group()
    selection.add_argument('--backend', nargs='+', metavar='NAME')
    selection.add_argument('--backend-graph', metavar='ROOT')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='nexus-catalog-') as directory:
        main(args.base, args.out, Path(directory), args.backend, args.backend_graph, args.libraries)
