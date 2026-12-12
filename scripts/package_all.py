"""Assemble the ten production plugin distributions from freshly built artifacts."""

import argparse
import base64
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import tarfile
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
PLUGINS = ROOT / 'plugins'


def load(path):
    return json.loads(path.read_text(encoding='utf-8'))


def encode(data):
    return (json.dumps(data, ensure_ascii=False, indent=2) + '\n').encode()


def manifest(name, backend_only=False):
    directory = PLUGINS / name
    package = load(directory / 'package.json')
    if package['name'] != '@nexus-terminal/' + name or not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', package['version']):
        raise ValueError(f'{name}: mismatched plugin identity or invalid version')
    entries = {}
    if (directory / 'src/browser/index.ts').is_file():
        entries['frontend'] = 'dist/browser/index.js'
    if (directory / 'Cargo.toml').is_file():
        entries['backend'] = 'native/backend.so'
    if not entries or package['nexus']['entry'] != entries:
        raise ValueError(f'{name}: manifest entries do not match sources')
    if backend_only:
        if 'backend' not in entries:
            raise ValueError(f'{name}: missing native backend')
        package['nexus']['entry'].pop('frontend', None)
    return package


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
        notice = PLUGINS / name / 'NOTICE'
        if notice.is_file():
            yield 'NOTICE', notice.read_bytes()
    if 'frontend' in package['nexus']['entry']:
        directory = PLUGINS / name / 'dist/browser'
        for entry in ['index.js', 'index.css', 'third-party-licenses.md']:
            if not (directory / entry).is_file():
                raise ValueError(f'{name}: missing {entry}')
        for asset in sorted(directory.rglob('*')):
            if asset.is_symlink() or asset.suffix in {'.map', '.ts', '.node', '.so', '.vue'}:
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


def main(base, out, stage, backends):
    url = urlsplit(base)
    if url.scheme not in {'http', 'https'} or not url.hostname or url.username is not None or url.query or url.fragment:
        raise ValueError('Invalid repository base URL')
    info = subprocess.check_output(['rustc', '-vV'], text=True)
    target = next(line[6:] for line in info.splitlines() if line.startswith('host: '))
    arch = {'x86_64-unknown-linux-gnu': 'amd64', 'aarch64-unknown-linux-gnu': 'arm64'}.get(target)
    if not arch:
        raise ValueError(f'Unsupported native target: {target}')
    # A shared target directory lets independent crates reuse identical dependencies.
    os.environ.setdefault('CARGO_TARGET_DIR', str(ROOT / 'target'))
    catalog = []
    names = set(backends) if backends else {p.name for p in PLUGINS.iterdir() if p.is_dir()}
    for name in sorted(names):
        package = manifest(name, bool(backends))
        library = build(name, package['version'], target) if 'backend' in package['nexus']['entry'] else None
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
    parser.add_argument('--backend', nargs='+', choices=sorted(p.parent.name for p in PLUGINS.glob('*/Cargo.toml')))
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='nexus-catalog-') as directory:
        main(args.base, args.out, Path(directory), args.backend)
