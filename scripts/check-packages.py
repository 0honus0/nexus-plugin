"""Check an assembled local catalog against its source tree without running plugins."""

from pathlib import Path
import sys
import tarfile

from plugin_sources import load, order, plugins
from release import ARCHES, index, validate_distribution


def check(catalog):
    sources = plugins()
    order(sources)
    items = index(load(catalog))
    if sources.keys() != items.keys():
        missing = sorted(sources.keys() - items.keys())
        unknown = sorted(items.keys() - sources.keys())
        raise ValueError(f'Catalog differs from plugin sources, missing {missing}, unexpected {unknown}')
    for key, package in sources.items():
        release, = items[key]
        arch = None
        if 'backend' in package['nexus']['entry']:
            distribution, = release['distributions']
            target = distribution.get('platform')
            if not isinstance(target, dict) or target.get('arch') not in ARCHES:
                raise ValueError(f'{key}: missing or invalid native platform')
            arch = target['arch']
        validate_distribution(catalog.parent, package, release, arch)
    return len(sources)


if __name__ == '__main__':
    if len(sys.argv) != 2:
        sys.exit('Usage: check-packages.py <path to catalog.json>')
    try:
        print(f'Validated {check(Path(sys.argv[1]))} plugin distributions')
    except (KeyError, ValueError, OSError, tarfile.TarError) as error:
        raise SystemExit(str(error)) from error
