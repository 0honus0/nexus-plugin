"""Source contracts shared by local packaging, validation and release planning."""

from graphlib import TopologicalSorter
import json
from pathlib import Path
import re
import tomllib

ROOT = Path(__file__).resolve().parents[1]
PLUGINS = ROOT / 'plugins'
PREFIX = '@nexus-terminal/'
PLUGIN_NAME = re.compile(r'[a-z0-9][a-z0-9-]*')


def load(path):
    return json.loads(path.read_text(encoding='utf-8'))


def version(value):
    if not re.fullmatch(r'(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}', value):
        raise ValueError(f'Expected a stable MAJOR.MINOR.PATCH version, got {value}')
    parts = tuple(map(int, value.split('.')))
    if max(parts) >= 2**53:
        raise ValueError(f'Version exceeds browser integer range: {value}')
    return parts


def manifest(directory):
    name = directory.name
    if not PLUGIN_NAME.fullmatch(name):
        raise ValueError(f'Invalid plugin name: {name}')
    package = load(directory / 'package.json')
    if package['name'] != PREFIX + name or package.get('private') or package['type'] != 'module':
        raise ValueError(f'{name}: expected a public plugin module matching the directory name')
    version(package['version'])
    nexus = package['nexus']
    entries = {}
    if (directory / 'src/browser/index.ts').is_file():
        entries['frontend'] = 'dist/browser/index.js'
    if (directory / 'src/backend/lib.rs').is_file() or (directory / 'Cargo.toml').is_file():
        entries['backend'] = 'native/backend.so'
        cargo = tomllib.loads((directory / 'Cargo.toml').read_text(encoding='utf-8'))
        crate = cargo['package']
        locked = tomllib.loads((directory / 'Cargo.lock').read_text(encoding='utf-8'))['package']
        if (crate['name'] != 'nexus-' + name or crate['version'] != package['version']
                or not any(p['name'] == crate['name'] and p['version'] == crate['version'] for p in locked)):
            raise ValueError(f'{name}: package.json, Cargo.toml and Cargo.lock must agree')
        lib = cargo.get('lib', {})
        if (lib.get('crate-type') != ['cdylib'] or lib.get('path') != 'src/backend/lib.rs'
                or not (directory / 'src/backend/lib.rs').is_file()):
            raise ValueError(f'{name}: expected a cdylib at src/backend/lib.rs')
    if not entries or nexus['entry'] != entries:
        raise ValueError(f'{name}: manifest entries do not match sources')
    public = nexus.get('prelogin', False)
    if not isinstance(public, bool) or (public and 'frontend' not in entries):
        raise ValueError(f'{name}: prelogin must be boolean and requires a frontend')
    if 'login' in nexus:
        login = nexus['login']
        if (not isinstance(login, dict) or set(login) - {'redirect'} != {'id', 'start', 'finish'}
                or not isinstance(login.get('redirect', False), bool) or public or set(entries) != {'frontend', 'backend'}
                or not all(isinstance(login[key], str) and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}', login[key])
                           for key in ('id', 'start', 'finish'))
                or login['id'] == 'password' or login['start'] == login['finish']):
            raise ValueError(f'{name}: invalid login declaration or entrypoints')
    if 'optionalServices' in nexus:
        services = nexus['optionalServices']
        if 'frontend' not in entries or not isinstance(services, dict):
            raise ValueError(f'{name}: optionalServices requires a browser entry and a map of providers')
        for provider, required in services.items():
            if (not provider.startswith(PREFIX) or not PLUGIN_NAME.fullmatch(provider[len(PREFIX):])
                    or provider == package['name'] or provider in dependencies(package)):
                raise ValueError(f'{name}: invalid optionalServices provider {provider}')
            requirement(required)
    return package


def plugins(root=PLUGINS):
    packages = {}
    for directory in sorted(root.iterdir()):
        # A deleted plugin can leave ignored dist/ and target/ directories behind.
        if not directory.is_dir():
            continue
        if not any((directory / marker).exists() for marker in ('package.json', 'src', 'Cargo.toml')):
            continue
        package = manifest(directory)
        packages[package['name']] = package
    if not packages:
        raise ValueError(f'No plugin sources in {root}')
    return packages


def requirement(required):
    if not isinstance(required, str):
        raise ValueError(f'Invalid version requirement: {required}')
    for operator in ('>=', '~'):
        if required.startswith(operator):
            return operator, version(required[len(operator):])
    return '', version(required)


def compatible(actual, required):
    operator, minimum = requirement(required)
    current = version(actual)
    if operator == '>=':
        return current >= minimum
    if operator == '~':
        return current >= minimum and current[:2] == minimum[:2]
    return current == minimum


def dependencies(package):
    return package['nexus'].get('dependsOn', {})


def order(packages):
    graph = TopologicalSorter()
    for key, package in packages.items():
        for dep, required in dependencies(package).items():
            if dep not in packages or not compatible(packages[dep]['version'], required):
                raise ValueError(f'{key} requires {dep} {required}')
        # Optional services never impose an installation or release order.
        for dep, required in package['nexus'].get('optionalServices', {}).items():
            provider = packages.get(dep)
            if (provider and compatible(provider['version'], required)
                    and 'frontend' not in provider['nexus']['entry']):
                raise ValueError(f'{key}: optional service {dep} has no browser entry')
        graph.add(key, *dependencies(package))
    return list(graph.static_order())
