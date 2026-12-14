"""Publish the tested official artifacts. Only manual dev and main jobs may publish."""

import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

from release import CATALOGS, REPOSITORY, assemble, encode, filename, merge, plan, plugins, tag, validate_archive


def run(*args, data=None):
    return subprocess.run(args, input=data, text=True, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, check=True).stdout.strip()


def api(method, path, body):
    response = run('gh', 'api', '--method', method, f'repos/{REPOSITORY}/git/{path}',
                   '--input', '-', data=json.dumps(body))
    return json.loads(response)


def verify_run(env):
    ref = env.get('GITHUB_REF', '')
    branch = ref.removeprefix('refs/heads/')
    if (env.get('GITHUB_REPOSITORY') != REPOSITORY or not ref.startswith('refs/heads/')
            or branch not in CATALOGS or env.get('GITHUB_EVENT_NAME') != 'workflow_dispatch'
            or not re.fullmatch(r'[0-9a-f]{40}', env.get('GITHUB_SHA', ''))):
        raise ValueError('Only manual releases from the official main or dev branch may publish')
    return branch


def verify_source(source, head, branch):
    run('git', 'merge-base', '--is-ancestor', source, head)
    run('git', 'diff', '--quiet', source, head, '--', '.', ':(exclude)' + CATALOGS[branch])


def current_catalog(source, branch):
    run('git', 'fetch', '--no-tags', 'origin', 'refs/heads/' + branch)
    head = run('git', 'rev-parse', 'FETCH_HEAD')
    verify_source(source, head, branch)
    return head, json.loads(run('git', 'show', 'FETCH_HEAD:' + CATALOGS[branch]))


def release_info(name):
    try:
        return json.loads(run('gh', 'release', 'view', name, '--json', 'isDraft,assets'))
    except subprocess.CalledProcessError as error:
        if 'release not found' in error.stderr.lower():
            return None
        raise


def publish_assets(release, artifacts, source, branch):
    package = release['package']
    name = tag(package, branch)
    ref = 'refs/tags/' + name
    if run('git', 'tag', '--list', name):
        verify_source(run('git', 'rev-parse', ref + '^{commit}'), source, branch)
    else:
        api('POST', 'refs', {'ref': ref, 'sha': source})
    info = release_info(name)
    if info is None:
        run('gh', 'release', 'create', name, '--verify-tag', '--draft', '--latest=false',
            '--prerelease=' + str(branch == 'dev').lower(),
            '--title', name, '--notes', f'{package["name"]} {package["version"]}')
        info = release_info(name)
    existing = {asset['name'] for asset in info['assets']}
    for dist in release['distributions']:
        arch = dist.get('platform', {}).get('arch')
        file = filename(package, arch)
        path = artifacts / (arch or 'amd64') / file
        if file not in existing:
            if not info['isDraft']:
                raise ValueError(f'{name}: published release is missing {file}')
            run('gh', 'release', 'upload', name, str(path))
        # Verify the actual downloadable bytes, including on a retry. Never clobber an asset.
        with tempfile.TemporaryDirectory() as directory:
            run('gh', 'release', 'download', name, '--pattern', file, '--dir', directory)
            if validate_archive(Path(directory) / file, package, arch) != dist['integrity']:
                raise ValueError(f'{name}: uploaded {file} differs from the tested package')
    if info['isDraft']:
        run('gh', 'release', 'edit', name, '--draft=false', '--latest=false')
    if release_info(name)['isDraft']:
        raise ValueError(f'{name}: release is still a draft')


def update_catalog(source, releases, branch):
    # A non-forced ref update cannot discard a concurrent commit.
    # Re-read and merge a concurrent catalog append on the next attempt.
    for _ in range(3):
        head, catalog = current_catalog(source, branch)
        updated = merge(catalog, releases)
        if updated == catalog:
            return
        tree = api('POST', 'trees', {
            'base_tree': run('git', 'rev-parse', head + '^{tree}'),
            'tree': [{'path': CATALOGS[branch], 'mode': '100644', 'type': 'blob',
                      'content': encode(updated).decode()}],
        })
        commit = api('POST', 'commits', {
            'message': 'Publish ' + ', '.join(tag(r['package'], branch) for r in releases),
            'tree': tree['sha'], 'parents': [head],
        })
        try:
            api('PATCH', 'refs/heads/' + branch, {'sha': commit['sha'], 'force': False})
            return
        except subprocess.CalledProcessError as error:
            if not re.search(r'HTTP (409|422)', error.stderr):
                raise
    raise RuntimeError('Concurrent branch updates prevented publication. Retry the same release.')


def publish(artifacts, env):
    branch = verify_run(env)
    source = env['GITHUB_SHA']
    if run('git', 'rev-parse', 'HEAD') != source:
        raise ValueError('Checkout differs from the tested commit')
    _, history = current_catalog(source, branch)
    selected = plan(plugins(), history, env.get('RELEASE_PLUGIN', ''), env.get('RELEASE_VERSION', ''))
    if not selected:
        print('No unpublished versions')
        return
    releases = assemble(selected, artifacts, branch)
    merge(history, releases)  # Validate the entire candidate before creating any tags.
    for release in releases:
        current_catalog(source, branch)
        publish_assets(release, artifacts, source, branch)
    update_catalog(source, releases, branch)


if __name__ == '__main__':
    try:
        publish(Path(os.environ['RELEASE_ARTIFACTS']), os.environ)
    except ValueError as error:
        raise SystemExit(str(error)) from error
    except subprocess.CalledProcessError as error:
        raise SystemExit(error.stderr or 'Release command failed. Check branch and release tag sources.') from error
