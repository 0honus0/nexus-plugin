"""Select the matching official host release, or pin a source build for joint work."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess

from plugin_sources import compatible, plugins

HOST = '0honus0/nexus-terminal'


def select(releases, branch, requirements):
    for item in releases:
        if item['draft'] or item['prerelease'] != (branch == 'dev'):
            continue
        tag = item['tag_name']
        match = re.fullmatch(r'v(\d+\.\d+\.\d+)' + (r'-dev\.\d+' if branch == 'dev' else ''), tag)
        if not match or not all(compatible(match[1], required) for required in requirements):
            continue
        name = f'nexus-terminal-{match[1]}.tgz'
        asset, = [a for a in item['assets'] if a['name'] == name]
        if not re.fullmatch(r'sha256:[0-9a-f]{64}', asset.get('digest') or ''):
            raise ValueError(f'{tag} has no verified SDK digest')
        return tag, name, asset['digest'][7:]
    return branch, '', ''


def check_layout(host):
    # The harness and its isolated SSH peer are CI inputs, not runtime dependencies.
    suite = host / 'backend/integration'
    if not any(suite.glob('*_test.go')) or not any((suite / 'testdata/ssh/server').glob('*.go')):
        raise ValueError('Selected host lacks backend/integration or its SSH fixture; choose a compatible host_ref')


def main():
    branch = os.environ['BRANCH']
    ref = os.environ.get('HOST_REF')
    # Development builds can share a version while changing the SDK. The
    # source job resolves this branch once and pins all consumers to its SHA.
    if not ref and branch == 'dev':
        ref = branch
    name = digest = ''
    if not ref:
        # Only a missing compatible release permits a source build. API errors are fatal.
        data = subprocess.check_output(['gh', 'api', '--paginate', f'repos/{HOST}/releases?per_page=100',
                                        '--jq', '.[] | @json'], text=True)
        requirements = [p['peerDependencies']['nexus-terminal'] for p in plugins().values()]
        ref, name, digest = select(map(json.loads, data.splitlines()), branch, requirements)
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._/-]*', ref):
        raise ValueError('Expected a host branch, tag or commit')
    print(f'Host {ref}, SDK {name or "from source"}')
    with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
        print(f'ref={ref}\nsdk={name}\ndigest={digest}', file=output)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check-layout', type=Path)
    args = parser.parse_args()
    if args.check_layout:
        check_layout(args.check_layout)
    else:
        main()
